// src/service.ts
import { randomUUID as randomUUID15, createHash as createHash12 } from "node:crypto";
import { types as utilTypes } from "node:util";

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
    const token4 = cardToken(item);
    if (!token4 || out.includes(token4)) return void 0;
    out.push(token4);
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
  const invalid6 = () => {
    throw new Error(KNOWLEDGE_CARD_META_INVALID);
  };
  if (!exact(value, CARD_META_KEYS)) return invalid6();
  const meta = value;
  if (!CARD_SCENARIO_FAMILIES.includes(meta.scenarioFamily)) invalid6();
  const appliesTo = meta.appliesTo;
  if (!exact(appliesTo, ["pageSet", "edcFamilies"])) invalid6();
  const applies = appliesTo;
  const pageSet = cardPages(applies.pageSet);
  const edcFamilies = cardTokens(applies.edcFamilies, 16);
  if (!pageSet || !edcFamilies) invalid6();
  const rawSlots = meta.evidenceSlots;
  if (!Array.isArray(rawSlots) || !rawSlots.length || rawSlots.length > 16) invalid6();
  const slots = [];
  for (const raw of rawSlots) {
    if (!exactWithOptional(raw, ["slot", "sourcePriority", "requiredWhen"], ["onMissing"])) invalid6();
    const entry = raw;
    const slot = cardToken(entry.slot);
    const sourcePriority = cardTokens(entry.sourcePriority, 16);
    const requiredWhen = cardToken(entry.requiredWhen);
    if (!slot || !sourcePriority || !requiredWhen || slots.some((held) => held.slot === slot)) invalid6();
    if (entry.onMissing !== void 0 && !CARD_SLOT_MISSING_BEHAVIORS.includes(entry.onMissing)) invalid6();
    slots.push(Object.freeze({
      slot,
      sourcePriority: Object.freeze(sourcePriority),
      requiredWhen,
      ...entry.onMissing !== void 0 ? { onMissing: entry.onMissing } : {}
    }));
  }
  const rawTriage = meta.triage;
  if (!Array.isArray(rawTriage) || !rawTriage.length || rawTriage.length > 16) invalid6();
  const triage = [];
  for (const raw of rawTriage) {
    if (!exactWithOptional(raw, ["page", "rule"], ["when"])) invalid6();
    const entry = raw;
    const page = typeof entry.page === "string" && CARD_PAGES.includes(entry.page) ? entry.page : void 0;
    const rule = cardToken(entry.rule);
    const when = entry.when === void 0 ? void 0 : cardToken(entry.when);
    if (!page || !rule || entry.when !== void 0 && !when || triage.some((held) => held.page === page && held.rule === rule)) invalid6();
    triage.push(Object.freeze({ page, rule, ...when !== void 0 ? { when } : {} }));
  }
  const rawConflicts = meta.conflictsWith;
  if (!Array.isArray(rawConflicts) || rawConflicts.length > 16) invalid6();
  const conflictsWith = [];
  for (const raw of rawConflicts) {
    if (!exact(raw, ["knowledgeId", "relation"])) invalid6();
    const entry = raw;
    const knowledgeId = typeof entry.knowledgeId === "string" && CARD_ID.test(entry.knowledgeId) ? entry.knowledgeId : void 0;
    if (!knowledgeId || !CARD_CONFLICT_RELATIONS.includes(entry.relation)) invalid6();
    if (conflictsWith.some((held) => held.knowledgeId === knowledgeId)) invalid6();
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
function exact(value, keys2) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(value).length === keys2.length && keys2.every((key) => descriptors[key] !== void 0 && "value" in descriptors[key]);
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
var REAL_DATA_PATTERNS = {
  SUBJECT_ID: /\b(?:SUBJ|SUBJECT|PATIENT|PAT|SCR|SCREEN|SUB)[-_]?\d{2,}(?:[-_]\d{1,4})?\b/i,
  SUBJECT_ID_ZH: /(?:受试者|患者|病人|筛选号|入组号)\s*(?:编号|号|ID|id)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  PATIENT_INFO_ZH: /(?:受试者|患者|病人)\s*(?:姓名|名字|性别|年龄|出生日期|出生|电话|手机|住址|地址|身份|证件|信息|资料)\s*[:：=#-]\s*\S+/,
  STUDY_CODE: /\b(?:study|protocol|scheme|trial)\s*(?:id|no\.?|number|code)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/i,
  STUDY_CODE_ZH: /(?:项目|方案|研究)\s*(?:编号|号)\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  LABELED_ID_ZH: /(?:项目名称|项目代号|项目编号|项目编码|方案名称|方案编号|方案号|研究名称|研究编号|中心名称|中心编号|中心名|站点名称|医院名称|受试者编号|受试者姓名|患者编号|患者姓名)\s*[:：=#-]\s*\S+/,
  SITE_ID: /\b(?:site|center|centre)\s*(?:no\.?|number|id)?\s*[:：=#-]?\s*\d{2,}\b/i,
  // 中文中心：中心编号/号/ID、中心：名称、或紧跟数字的“中心07”（排除“中心3期”这类分期表述）。
  SITE_ZH: /(?:研究中心|中心|站点|医院)\s*(?:编号|号|ID|id)\s*[:：=#-]?\s*[A-Za-z0-9][A-Za-z0-9._-]*|(?:研究中心|中心|站点|医院)\s*[:：=#-]\s*\S+|(?:研究中心|中心|站点|医院)\d{1,4}(?!\s*期)/,
  DATE: /\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|(?:19|20)\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/,
  CREDENTIAL: /(?:password|passwd|pwd|secret|api[\s_-]?key|token|bearer|authorization)\s*[:：=＝]\s*\S{4,}|(?:密码|口令|令牌|密钥|秘钥|凭证)\s*[:：=＝]\s*\S{3,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  REAL_COUNT: /\b\d+\s*(?:patients?|subjects?|participants?|sites?|centers?|centres?)\b/i,
  REAL_COUNT_ZH: /(?:患者|受试者|病例|中心)\s*\d+\s*(?:例|名|个|人|家)?(?!\s*期)|\d+\s*(?:例|名|位|个)\s*(?:患者|受试者|病人|病例|中心|研究中心)|(?:入组|筛选|随机)\s*(?:人数|例数)?\s*[:：=]?\s*\d+\s*(?:例|名|人|位)/
};
var REAL_DATA_CATEGORIES = Object.keys(REAL_DATA_PATTERNS);
var ID_CODE_SEGMENT = /(^|\.)[a-z]{2,6}\d{2,4}(?=\.|$)/gi;
var FATAL_ANY_SCOPE = /* @__PURE__ */ new Set([
  "LOCAL_PATH",
  "UNC_PATH",
  "EMAIL",
  "PHONE",
  "ID_NUMBER",
  ...REAL_DATA_CATEGORIES
]);
var countMatches = (text2, pattern) => {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  return (text2.match(global) ?? []).length;
};
function scanRealDataHits(text2) {
  const hits = {};
  for (const category of REAL_DATA_CATEGORIES) {
    const count = countMatches(text2, REAL_DATA_PATTERNS[category]);
    if (count > 0) hits[category] = count;
  }
  return hits;
}
function mergeHygieneHits(...parts) {
  const merged = {};
  for (const part of parts) {
    if (!part) continue;
    for (const category of Object.keys(part)) {
      const count = part[category] ?? 0;
      if (count > (merged[category] ?? 0)) merged[category] = count;
    }
  }
  return merged;
}
function scanSensitive(text2, knowledgeId) {
  const hits = {};
  const add = (category, count) => {
    if (count > 0) hits[category] = (hits[category] ?? 0) + count;
  };
  for (const category of Object.keys(PATTERNS)) add(category, countMatches(text2, PATTERNS[category]));
  for (const category of REAL_DATA_CATEGORIES) add(category, countMatches(text2, REAL_DATA_PATTERNS[category]));
  add("PROJECT_CODE", (knowledgeId.match(ID_CODE_SEGMENT) ?? []).length);
  return hits;
}
function createSensitiveContentHygieneChecker() {
  return (input) => {
    const hits = scanSensitive(input.text, input.knowledgeId);
    const fatal = Object.keys(hits).some(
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
    const text2 = value[key];
    if (typeof text2 !== "string" || !text2.trim() || text2.length > 5e4) throw new Error("KNOWLEDGE_TEXT_INVALID");
    result[key] = text2;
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

// src/pg/pg-knowledge-store.ts
import { randomUUID as randomUUID7 } from "node:crypto";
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
function confirmedFacts(profile) {
  const facts = {};
  for (const key of PROFILE_FIELD_KEYS) {
    const field = profile[key];
    if (field.confidence === "high" && field.value !== null) facts[key] = field.value;
  }
  return facts;
}
function toEdcProjectContext(profile) {
  const field = profile.edcFamily;
  return { edcFamily: field.confidence === "high" && field.value !== null ? field.value : null };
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

// src/pg/ensure-learning-role-columns.ts
var ROLE_COLUMNS = [
  {
    table: "learning_cases",
    columns: [
      { name: "role_id", ddl: "ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS role_id TEXT;" },
      { name: "scenario", ddl: "ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS scenario TEXT;" },
      { name: "role_version", ddl: "ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS role_version TEXT;" }
    ]
  },
  {
    table: "learning_proposals",
    columns: [
      { name: "role_id", ddl: "ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS role_id TEXT;" },
      { name: "scenario", ddl: "ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS scenario TEXT;" },
      { name: "role_version", ddl: "ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS role_version TEXT;" }
    ]
  }
];
var ROLE_INDEXES = [
  { table: "learning_cases", index: "lc_role", ddl: "CREATE INDEX IF NOT EXISTS lc_role ON learning_cases(org_id,region,role_id);" },
  { table: "learning_proposals", index: "lp_role", ddl: "CREATE INDEX IF NOT EXISTS lp_role ON learning_proposals(org_id,region,role_id);" }
];
var LEARNING_ROLE_COLUMN_STATEMENTS = ROLE_COLUMNS.flatMap(({ columns }) => columns.map((c) => c.ddl));
var LEARNING_ROLE_INDEX_STATEMENTS = ROLE_INDEXES.map((item) => item.ddl);
function queryRows(bridge, sql, params = []) {
  return bridge.call("query", { sql, params }).rows;
}
function fail2(table, target, error) {
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(`KNOWLEDGE_PG_ENSURE_FAILED:${table}:${target}: ${detail}`);
  wrapped.code = "KNOWLEDGE_PG_ENSURE_FAILED";
  wrapped.cause = error;
  throw wrapped;
}
function ensureLearningRoleColumns(bridge) {
  for (const { table, columns } of ROLE_COLUMNS) {
    let existing;
    try {
      existing = queryRows(
        bridge,
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
        [table]
      ).map((row) => String(row.column_name));
    } catch (error) {
      fail2(table, "inspect-columns", error);
    }
    if (existing.length === 0) continue;
    for (const column of columns) {
      if (existing.includes(column.name)) continue;
      try {
        bridge.call("sql", { sql: column.ddl });
      } catch (error) {
        fail2(table, column.name, error);
      }
    }
  }
  for (const { table, index, ddl } of ROLE_INDEXES) {
    try {
      const tables = queryRows(
        bridge,
        "SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1",
        [table]
      );
      if (tables.length === 0) continue;
      const found = queryRows(
        bridge,
        "SELECT 1 AS present FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1",
        [index]
      );
      if (found.length > 0) continue;
      bridge.call("sql", { sql: ddl });
    } catch (error) {
      fail2(table, index, error);
    }
  }
}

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
function pgEl10ExperiencePatternPath() {
  return join2(pgPackageRoot(), "pg", "migrations", "el-10-experience-pattern.sql");
}
function pgSchemaDigest() {
  const hash = createHash3("sha256").update(readFileSync(pgSchemaPath()));
  hash.update("\n--search-indexes\n").update(readFileSync(pgSearchIndexPath()));
  hash.update("\n--asset-bytes\n").update(readFileSync(pgAssetBytesPath()));
  hash.update("\n--el-09-decision-evidence\n").update(readFileSync(pgEl09DecisionEvidencePath()));
  hash.update("\n--el-10-experience-pattern\n").update(readFileSync(pgEl10ExperiencePatternPath()));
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
    ensureLearningRoleColumns(bridge);
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgSchemaPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgSearchIndexPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgAssetBytesPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgEl09DecisionEvidencePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgEl10ExperiencePatternPath(), "utf8")) });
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
  const invalid6 = () => new Error("KNOWLEDGE_CONFIG_INVALID:instanceOrg");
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
    if (!access?.eligible || !configured) throw invalid6();
    const rows = conn.query("SELECT store_kind,schema_version FROM public.store_identity");
    if (rows.length !== 1 || rows[0].store_kind !== "platform-knowledge" || Number(rows[0].schema_version) !== 24)
      throw invalid6();
  }
  const [state] = conn.query(`SELECT c.relrowsecurity AS secured,
      (SELECT value FROM knowledge_audit_meta WHERE key='audit_instance_org_id') AS pinned,
      nullif(current_setting('app.org_id', true),'') AS current_org
    FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('knowledge_events')`);
  if (!production && state?.secured === false && state.pinned === null && configured === void 0) return void 0;
  if (state?.secured !== true || !configured || configured !== state.pinned || state.current_org !== null && state.current_org !== configured) throw invalid6();
  try {
    identifier(configured);
  } catch {
    throw invalid6();
  }
  const [evidence] = conn.query(`SELECT count(*) AS total,
      bool_or(l.table_name='knowledge_events' AND c.oid=to_regclass('knowledge_events')) AS events,
      bool_or(l.table_name='learning_case_decisions' AND c.oid=to_regclass('learning_case_decisions')) AS decisions,
      count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity AND k.convalidated
        AND pg_catalog.pg_get_expr(k.conbin, k.conrelid) =
          pg_catalog.format('((org_id IS NOT NULL) AND (org_id = %L::text))', ?::text)) AS checked
    FROM app.rls_ledger l
    LEFT JOIN pg_catalog.pg_class c ON c.oid=to_regclass(pg_catalog.format('public.%I',l.table_name))
    LEFT JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.conname='knowledge_instance_org_check' AND k.contype='c'
    WHERE l.store_kind='knowledge' AND l.rls_enabled`, [configured]);
  if (Number(evidence?.total) !== 29 || Number(evidence.checked) !== 29 || evidence.events !== true || evidence.decisions !== true) throw invalid6();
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
  const pending2 = state.pending ?? [];
  if (pending2.length === 0) return;
  const sink = state.sink;
  if (!sink) {
    state.pending = void 0;
    return;
  }
  const rebaselining = pending2.some((entry) => entry.kind === "rebaseline");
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
    for (const entry of pending2) {
      if (entry.kind === "anchor" && entry.anchor && entry.anchor.anchorId <= maxAnchorId)
        throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REPLAY");
      sink.append(entry);
      if (entry.kind === "anchor" && entry.anchor) maxAnchorId = Math.max(maxAnchorId, entry.anchor.anchorId);
    }
    appendExternalTail(conn, JSON.stringify({ n: entries.length + pending2.length, last: entryFingerprint(pending2[pending2.length - 1]) }));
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
function isPrevHashConflict(error) {
  const candidate = error;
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
      if (attempt < conn.auditRetryLimit && isPrevHashConflict(error)) continue;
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
      clauses.push(`AND (r.project_id=? OR r.id IN (
        SELECT c.proposal::jsonb ->> 'knowledgeId' FROM learning_cases c
        WHERE c.org_id=? AND c.region=? AND c.project_id=? AND c.proposal IS NOT NULL))`);
      args.push(page.projectId, orgId, region, page.projectId);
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
  const previous = get(conn, body.knowledgeId, void 0, namespace);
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
function setState(conn, id, revision, state, details, namespace) {
  const tenant = writeNamespace(conn, id, revision, namespace);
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
function releasePointerSwitch(conn, pluginId, tenant, releaseId, manifestDigest2, expectedVersion) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (expectedVersion === 0) {
    const inserted = conn.execute(
      "INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?) ON CONFLICT DO NOTHING",
      [pluginId, tenant.orgId ?? "", tenant.region ?? "", releaseId, now]
    );
    if (inserted !== 1) throw new Error("RELEASE_VERSION_STALE");
    return { releaseId, version: 1, manifestDigest: manifestDigest2 };
  }
  const changes = conn.execute(
    "UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?",
    [releaseId, now, pluginId, tenant.orgId ?? "", tenant.region ?? "", expectedVersion]
  );
  if (changes !== 1) throw new Error("RELEASE_VERSION_STALE");
  return { releaseId, version: expectedVersion + 1, manifestDigest: manifestDigest2 };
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
function runCitationFactsOf(citations, recordOf) {
  return citations.map((citation) => {
    const source = recordOf(citation.knowledgeId, citation.revision, citation.contentDigest);
    const meta = source?.cardMeta;
    return {
      runId: citation.runId,
      snapshotDigest: citation.snapshotDigest,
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
      ...source?.lastValidationAttempt ? { lastValidationAttempt: source.lastValidationAttempt } : {},
      ...source?.validationReceiptId ? { validationReceiptId: source.validationReceiptId } : {},
      ...source?.validationScope !== void 0 ? { validationScope: source.validationScope } : {}
    };
  });
}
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
function belongsToRevision(row, record) {
  if (!row.id || row.digest !== record.contentDigest) return false;
  if (row.binding === void 0) return record.orgId === void 0 && record.region === void 0 && !record.projectId;
  return row.binding === validationBinding(record);
}
function validationFacts(rows, contentDigest2, now) {
  const time = (row) => row.recordedAt === void 0 ? -Infinity : Date.parse(row.recordedAt);
  const ordered = rows.filter((row) => row.digest === contentDigest2 && row.id && time(row) <= now && (row.finishedAt === void 0 || Date.parse(row.finishedAt) <= now) && (row.scope === "CONTENT_CLAIMS" || row.scope === "TOOL_REGRESSION_ONLY")).sort((a, b) => time(b) - time(a) || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0));
  const last = ordered[0];
  if (!last) return {};
  const valid = ordered.find((row) => row.passed === true && (row.expiresAt === void 0 || Date.parse(row.expiresAt) > now));
  return {
    lastValidationAttempt: {
      id: last.id,
      scope: last.scope,
      passed: last.passed,
      ...last.recordedAt !== void 0 ? { at: last.recordedAt } : {}
    },
    ...valid ? { validationScope: valid.scope, validationReceiptId: valid.id } : {}
  };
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
    const binding2 = typeof body.reviewBinding === "string" ? body.reviewBinding : "";
    const consistent = (body.candidateDigest === void 0 || body.candidateDigest === row.candidate_digest) && (body.candidateId === void 0 || body.candidateId === knowledgeId) && (body.revision === void 0 || body.revision === revision) && (body.source === void 0 || body.source === "in-process" || body.source === "cross-process");
    const expiresAt = body.expiresAt ?? body.validUntil;
    return {
      ...recordedAt !== void 0 ? { recordedAt: String(recordedAt) } : {},
      ...expiresAt !== void 0 ? { expiresAt: String(expiresAt) } : {},
      id: String(row.id),
      digest: String(row.candidate_digest),
      binding: consistent ? binding2 : "",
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
  const counts2 = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
  const tenant = namespace ? feedbackTenantKey(namespace) : void 0;
  const tenantClause = tenant ? " AND org_id=? AND region=?" : "";
  const args = tenant ? [knowledgeId, revision, tenant.orgId, tenant.region] : [knowledgeId, revision];
  for (const row of conn.query(`SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?${tenantClause} GROUP BY kind`, args)) {
    const kind = String(row.kind);
    if (kind in counts2) counts2[kind] = Number(row.total);
  }
  return counts2;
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

// src/pg/store/learning.ts
function decodeCase(row) {
  return {
    caseId: String(row.case_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    ...row.project_id === null || row.project_id === void 0 ? {} : { projectId: String(row.project_id) },
    sourceEvent: JSON.parse(String(row.source_event)),
    hypothesisKey: String(row.hypothesis_key),
    ...row.category === null || row.category === void 0 ? {} : { category: String(row.category) },
    status: String(row.status),
    ...row.proposal === null ? {} : { proposal: JSON.parse(String(row.proposal)) },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
function learningCaseGet(conn, caseId) {
  const row = conn.query("SELECT * FROM learning_cases WHERE case_id=?", [caseId])[0];
  return row ? decodeCase(row) : void 0;
}
function learningCaseInsert(conn, record) {
  const clinical = record.sourceEvent.semantics?.clinical;
  conn.execute(
    "INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at,role_id,scenario,role_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [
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
      record.updatedAt,
      clinical?.roleId ?? null,
      clinical?.scenario ?? null,
      clinical?.roleVersion ?? null
    ]
  );
}
function learningCaseByEventKey(conn, tenant, pluginId, eventId, hypothesisKey) {
  const row = conn.query(
    "SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND event_id=? AND hypothesis_key=?",
    [tenant.orgId ?? "", tenant.region ?? "", pluginId, eventId, hypothesisKey]
  )[0];
  return row ? decodeCase(row) : void 0;
}
function learningCaseByKnowledgeId(conn, knowledgeId, tenant) {
  const rows = conn.query(
    "SELECT * FROM learning_cases WHERE proposal IS NOT NULL AND (proposal::jsonb ->> 'knowledgeId')=?" + (tenant ? " AND org_id=? AND region=?" : "") + " LIMIT 2",
    tenant ? [knowledgeId, tenant.orgId, tenant.region] : [knowledgeId]
  );
  if (rows.length > 1) throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
  return rows[0] ? decodeCase(rows[0]) : void 0;
}
function learningCaseUpdateStatus(conn, caseId, status, proposal, decision) {
  return conn.transaction(() => {
    const existing = learningCaseGet(conn, caseId);
    if (!existing) throw new Error("LEARNING_CASE_NOT_FOUND");
    if (existing.status === "PROPOSED") throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
    if (status === "PROPOSED" && (existing.status !== "PENDING" || !proposal))
      throw new Error("LEARNING_CASE_NOT_OPEN");
    if (decision && decision.expectedUpdatedAt !== existing.updatedAt) throw new Error("LEARNING_CASE_STALE");
    const previous = Date.parse(existing.updatedAt);
    const now = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    const affected = conn.execute("UPDATE learning_cases SET status=?, proposal=?, updated_at=? WHERE case_id=? AND status=? AND updated_at=?", [
      status,
      proposal ? canonical(proposal) : existing.proposal ? canonical(existing.proposal) : null,
      now,
      caseId,
      existing.status,
      existing.updatedAt
    ]);
    if (affected !== 1) throw new Error("LEARNING_CASE_STALE");
    if (status !== "PROPOSED") {
      if (!decision || !decision.actorId.trim() || (status === "CONFLICT" || existing.status === "CONFLICT" || status === "PENDING") && !decision.reason?.trim())
        throw new Error("LEARNING_DISPOSITION_INVALID");
      const code = status === "CONFLICT" ? "CONFLICT_REPORTED" : existing.status === "CONFLICT" ? "CONFLICT_RESOLVED" : status === "PENDING" ? "REOPENED" : "NOT_REUSABLE";
      const count = conn.execute(
        "INSERT INTO learning_case_decisions(decision_id,org_id,region,plugin_id,project_id,case_id,previous_status,next_status,expected_updated_at,decided_at,actor_id,actor_kind,source_digest,reason_code,decision_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
          digest([caseId, existing.updatedAt]),
          existing.orgId,
          existing.region,
          existing.pluginId,
          existing.projectId ?? null,
          caseId,
          existing.status,
          status,
          existing.updatedAt,
          now,
          decision.actorId,
          decision.actorKind,
          digest(existing.sourceEvent),
          code,
          decision.reason ?? null
        ]
      );
      if (count !== 1) throw new Error("LEARNING_DECISION_NOT_RECORDED");
    }
    return learningCaseGet(conn, caseId);
  });
}
function learningCaseProjectStats(conn, tenant, pluginId, status, projectId) {
  const projectClause = projectId !== void 0 ? " AND project_id=?" : "";
  const projectArgs = projectId !== void 0 ? [projectId] : [];
  const rows = status ? conn.query(
    `SELECT project_id, COUNT(*) AS total,
                SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
         FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND status=? AND project_id IS NOT NULL${projectClause}
         GROUP BY project_id ORDER BY project_id`,
    [tenant.orgId ?? "", tenant.region ?? "", pluginId, status, ...projectArgs]
  ) : conn.query(
    `SELECT project_id, COUNT(*) AS total,
                SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
         FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT NULL${projectClause}
         GROUP BY project_id ORDER BY project_id`,
    [tenant.orgId ?? "", tenant.region ?? "", pluginId, ...projectArgs]
  );
  return rows.map((row) => ({
    projectId: String(row.project_id),
    total: Number(row.total),
    pending: Number(row.pending)
  }));
}
function learningCasesList(conn, tenant, pluginId, options = {}) {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.status ? conn.query(
    "SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT DISTINCT FROM ? AND status=? ORDER BY created_at DESC, case_id LIMIT ?",
    [tenant.orgId ?? "", tenant.region ?? "", pluginId, tenant.projectId ?? null, options.status, limit]
  ) : conn.query(
    "SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT DISTINCT FROM ? ORDER BY created_at DESC, case_id LIMIT ?",
    [tenant.orgId ?? "", tenant.region ?? "", pluginId, tenant.projectId ?? null, limit]
  );
  return rows.map(decodeCase);
}
function learningCasesByRun(conn, tenant, pluginId, runId, options = {}) {
  if (typeof runId !== "string" || !runId.trim()) throw new Error("LEARNING_RUN_ID_INVALID");
  const clauses = ["org_id=?", "region=?", "plugin_id=?", "starts_with(event_id, ?)"];
  const args = [tenant.orgId ?? "", tenant.region ?? "", pluginId, `learning-fresh:${runId}:`];
  if (options.projectId !== void 0) {
    clauses.push("project_id=?");
    args.push(options.projectId);
  }
  if (options.status !== void 0) {
    clauses.push("status=?");
    args.push(options.status);
  }
  const rows = conn.query(
    `SELECT * FROM learning_cases WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, case_id LIMIT 200`,
    args
  );
  return rows.map(decodeCase);
}
function learningProposalGet(conn, tenant, idempotencyKey) {
  const row = conn.query(
    "SELECT * FROM learning_proposals WHERE org_id=? AND region=? AND idempotency_key=?",
    [tenant.orgId ?? "", tenant.region ?? "", idempotencyKey]
  )[0];
  if (!row) return void 0;
  return {
    caseId: String(row.case_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    contentDigest: String(row.content_digest),
    draftDigest: String(row.draft_digest)
  };
}
function learningProposalInsert(conn, input) {
  conn.execute(
    "INSERT INTO learning_proposals(org_id,region,idempotency_key,case_id,knowledge_id,revision,content_digest,draft_digest,created_at,role_id,scenario,role_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    [
      input.orgId ?? "",
      input.region ?? "",
      input.idempotencyKey,
      input.caseId,
      input.knowledgeId,
      input.revision,
      input.contentDigest,
      input.draftDigest,
      (/* @__PURE__ */ new Date()).toISOString(),
      input.roleId ?? null,
      input.scenario ?? null,
      input.roleVersion ?? null
    ]
  );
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
function revalidationOpenTargets(conn, keys2) {
  const open = /* @__PURE__ */ new Set();
  for (const key of keys2) {
    const row = conn.query(
      "SELECT 1 AS open FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN' LIMIT 1",
      [key.knowledgeId, key.revision]
    )[0];
    if (row) open.add(`${key.knowledgeId}@${key.revision}`);
  }
  return open;
}
function revalidationInsert(conn, value) {
  const keys2 = [value.knowledgeId, value.revision, value.orgId, value.region];
  conn.query("SELECT id FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? FOR UPDATE", keys2);
  const existing = conn.query(
    "SELECT * FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
    keys2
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

// src/pg/store/projections.ts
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
function projection(conn, key) {
  const row = conn.query("SELECT * FROM knowledge_projections WHERE projection_key=?", [key])[0];
  return row ? decodeProjection(row) : void 0;
}
function scopeFilter(scope) {
  return scope === void 0 ? { sql: "", params: [] } : { sql: " AND (detail::json ->> 'projectionScopeV1') = ?", params: [scope] };
}
function projectionsFor(conn, pluginId, limit, outcome, scope) {
  const filter = scopeFilter(scope);
  const rows = conn.query(
    `SELECT * FROM knowledge_projections WHERE plugin_id=?${filter.sql}${outcome ? " AND outcome=?" : ""}
      ORDER BY created_at DESC, projection_key DESC LIMIT ?`,
    [pluginId, ...filter.params, ...outcome ? [outcome] : [], limit]
  );
  return rows.map(decodeProjection);
}
function recordProjection(conn, value) {
  conn.execute(
    "INSERT INTO knowledge_projections(projection_key,plugin_id,event_id,contributor,projection_version,outcome,knowledge_id,detail,created_at,claimed_at,claimant) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    [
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
    ]
  );
}
function claimProjection(conn, projectionKey, claimant, claimedAt, scope) {
  const filter = scopeFilter(scope);
  const target = `WHERE projection_key=?${filter.sql}`;
  const params = [projectionKey, ...filter.params];
  const won = conn.query(
    `UPDATE knowledge_projections SET claimant=?,claimed_at=? ${target} AND claimant IS NULL RETURNING projection_key`,
    [claimant, claimedAt, ...params]
  );
  if (won.length === 1) return true;
  return conn.query(`SELECT 1 AS present FROM knowledge_projections ${target}`, params).length === 1;
}
function projectionMetrics(conn, pluginId, scope) {
  const filter = scopeFilter(scope);
  const row = conn.query(
    `SELECT
       COUNT(*) AS delivered,
       SUM(CASE WHEN outcome='PENDING_ANALYSIS' AND claimant IS NULL THEN 1 ELSE 0 END) AS pending_analysis,
       SUM(CASE WHEN claimant IS NOT NULL THEN 1 ELSE 0 END) AS claimed,
       SUM(CASE WHEN outcome='CANDIDATE' THEN 1 ELSE 0 END) AS candidate,
       SUM(CASE WHEN outcome='NO_REUSABLE_CONCLUSION' THEN 1 ELSE 0 END) AS no_reusable
     FROM knowledge_projections WHERE plugin_id=?${filter.sql}`,
    [pluginId, ...filter.params]
  )[0];
  return {
    delivered: Number(row?.delivered ?? 0),
    pendingAnalysis: Number(row?.pending_analysis ?? 0),
    claimed: Number(row?.claimed ?? 0),
    candidate: Number(row?.candidate ?? 0),
    noReusable: Number(row?.no_reusable ?? 0)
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
  const orgClause = tenant?.orgId !== void 0 ? "AND COALESCE(r.org_id,'')=?" : "";
  const regionClause = tenant?.region !== void 0 ? "AND COALESCE(r.region,'')=?" : "";
  const args = [pluginId, pluginId, projectId ?? ""];
  if (tenant?.orgId !== void 0) args.push(tenant.orgId);
  if (tenant?.region !== void 0) args.push(tenant.region);
  return conn.query(
    `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
    args
  ).map(decode2);
}
function ftsPage(conn, match, states, pluginId, projectId, facets, offset, limit, tenant) {
  const terms = searchTerms2(match);
  const stateList = [...new Set(states)];
  if (terms.length === 0 || stateList.length === 0) return { items: [], total: 0, refs: [] };
  const args = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate2("r.body", term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? "");
  const tenantClause = (tenant?.orgId !== void 0 ? " AND COALESCE(r.org_id,'')=?" : "") + (tenant?.region !== void 0 ? " AND COALESCE(r.region,'')=?" : "");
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
    const bodyTenantClause = (tenant?.orgId !== void 0 ? " AND COALESCE(org_id,'')=?" : "") + (tenant?.region !== void 0 ? " AND COALESCE(region,'')=?" : "");
    if (tenant?.orgId !== void 0) bodyArgs.push(tenant.orgId);
    if (tenant?.region !== void 0) bodyArgs.push(tenant.region);
    const bodyRows = conn.query(
      `SELECT * FROM knowledge_revisions WHERE (id, revision) IN (${placeholders})${bodyTenantClause}`,
      bodyArgs
    );
    const byRef = new Map(
      bodyRows.map((row) => [`${row.org_id ?? ""}\0${row.region ?? ""}\0${String(row.id)}:${Number(row.revision)}`, decode2(row)])
    );
    items = page.map((ref) => byRef.get(`${ref.tenant}${ref.id}:${ref.revision}`)).filter((record) => record !== void 0);
  }
  return {
    items,
    total: refs.length,
    refs: refs.map(({ id, revision, digest: digest3, state }) => ({ id, revision, digest: digest3, state }))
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
  const tenantClause = (options.orgId !== void 0 ? " AND COALESCE(r.org_id,'')=?" : "") + (options.region !== void 0 ? " AND COALESCE(r.region,'')=?" : "");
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
function setSeedState(conn, pluginId, knowledgeId, digest3, packageVersion) {
  conn.execute(
    "INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version",
    [pluginId, knowledgeId, digest3, packageVersion]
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
  const counts2 = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0, failureRate: null };
  for (const item of conn.query("SELECT outcome, COUNT(*) AS total FROM knowledge_run_usage WHERE knowledge_id=? AND revision=? GROUP BY outcome", [
    knowledgeId,
    revision
  ])) {
    const total = Number(item.total);
    counts2.runs += total;
    if (item.outcome === "SUCCEEDED") counts2.succeeded = total;
    else if (item.outcome === "FAILED") counts2.failed = total;
    else if (item.outcome === "CANCELLED") counts2.cancelled = total;
    else if (item.outcome === "UNKNOWN") counts2.unknown = total;
  }
  counts2.failureRate = counts2.runs > 0 ? counts2.failed / counts2.runs : null;
  return counts2;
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

// src/learning/learning-budget-schema.ts
var LEARNING_BUDGET_DEFAULT_CAP_PCT = 20;
var LEARNING_BUDGET_MAX_CAP_PCT = 20;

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
function learningBudgetGate(conn, options) {
  const scopeId = options.scopeId;
  if (typeof scopeId !== "string" || !scopeId) throw new Error("LEARNING_BUDGET_INVALID");
  if (!Number.isSafeInteger(options.totalCases) || options.totalCases < 0) throw new Error("LEARNING_BUDGET_INVALID");
  const capPct = options.capPct ?? LEARNING_BUDGET_DEFAULT_CAP_PCT;
  if (!Number.isSafeInteger(capPct) || capPct <= 0 || capPct > LEARNING_BUDGET_MAX_CAP_PCT)
    throw new Error("LEARNING_BUDGET_INVALID");
  const now = options.now ?? (() => (/* @__PURE__ */ new Date()).toISOString());
  conn.execute(
    "INSERT INTO learning_budget(scope_id,total_cases,succeeded_cases,cap_pct,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope_id) DO NOTHING",
    [scopeId, options.totalCases, 0, capPct, now()]
  );
  const current = () => {
    const row = conn.query("SELECT scope_id,total_cases,succeeded_cases,cap_pct,updated_at FROM learning_budget WHERE scope_id=?", [scopeId])[0];
    if (!row) throw new Error("LEARNING_BUDGET_NOT_FOUND");
    const totalCases = Number(row.total_cases);
    const succeededCases = Number(row.succeeded_cases);
    const storedCapPct = Number(row.cap_pct);
    return {
      scopeId: String(row.scope_id),
      totalCases,
      succeededCases,
      capPct: storedCapPct,
      maxSucceededCases: Math.floor(totalCases * storedCapPct / 100),
      updatedAt: String(row.updated_at)
    };
  };
  return {
    tryReserveSucceeded() {
      const row = current();
      if (row.succeededCases + 1 > row.maxSucceededCases) return false;
      const changes = conn.execute("UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?", [
        row.succeededCases + 1,
        now(),
        scopeId,
        row.succeededCases
      ]);
      return changes === 1;
    },
    releaseSucceeded() {
      const changes = conn.execute(
        "UPDATE learning_budget SET succeeded_cases=succeeded_cases-1, updated_at=? WHERE scope_id=? AND succeeded_cases>0",
        [now(), scopeId]
      );
      if (changes !== 1) throw new Error("LEARNING_BUDGET_RELEASE_FAILED");
    },
    snapshot() {
      return current();
    }
  };
}

// src/pg/store/decision-evidence.ts
import { randomUUID as randomUUID4 } from "node:crypto";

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
var DECISION_STATES = ["ACTIVE", "RETRACTED"];
var NEXT_ROUND_OUTCOMES = ["IMPROVED", "NOT_IMPROVED", "INCONCLUSIVE"];
var TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var VERSION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
var SHA256 = /^[a-f0-9]{64}$/i;
var ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
var ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
var CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
function invalid() {
  throw new Error(DECISION_EVIDENCE_INVALID);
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
function token(value, max) {
  if (typeof value !== "string") return false;
  if (max !== void 0 && value.length > max) return false;
  return TOKEN.test(value);
}
function versionToken(value) {
  return typeof value === "string" && VERSION_TOKEN.test(value);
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
  if (!isPlain(value)) invalid();
  if (!exactKeys(
    value,
    ["objectType", "businessObjectId", "version", "revision", "sha256"],
    ["visitId", "formId", "fieldName"]
  )) invalid();
  if (!DECISION_OBJECT_TYPES.includes(value.objectType)) invalid();
  if (!token(value.businessObjectId) || !versionToken(value.version) || !positiveInteger(value.revision) || !sha256(value.sha256))
    invalid();
  for (const key of ["visitId", "formId", "fieldName"]) {
    if (value[key] !== void 0 && !token(value[key])) invalid();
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
  if (!isPlain(value) || !exactKeys(value, ["entryId", "revision", "contentDigest", "scope"])) invalid();
  if (!token(value.entryId) || !positiveInteger(value.revision) || !sha256(value.contentDigest)) invalid();
  if (!DECISION_KNOWLEDGE_SCOPES.includes(value.scope)) invalid();
  return freeze2({
    entryId: value.entryId,
    revision: value.revision,
    contentDigest: value.contentDigest.toLowerCase(),
    scope: value.scope
  });
}
function parseNextRoundCheck(value) {
  if (!isPlain(value) || !exactKeys(value, ["plannedRoundId", "criterionId", "status"])) invalid();
  if (!token(value.plannedRoundId) || !token(value.criterionId)) invalid();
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
    if (!isPlain(raw) || !exactKeys(raw, ["kind", "eventId", "runId"])) invalid();
    if (!DECISION_USAGE_KINDS.includes(raw.kind)) invalid();
    if (!token(raw.eventId) || !token(raw.runId)) invalid();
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
  if (!isPlain(options)) invalid();
  if (!token(options.trustedRole)) invalid();
  if (options.trustedProjectId !== void 0 && !token(options.trustedProjectId)) invalid();
  if (options.trustedRegion !== void 0 && !token(options.trustedRegion)) invalid();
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
  if (!isPlain(options)) invalid();
  const trusted = resolveTrustedRole(options);
  const limit = resolveRationaleLimit(options);
  const clock = nowMs(options.now);
  if (!isPlain(input) || !exactKeys(input, REQUIRED_KEYS, ["correctionId"])) invalid();
  const raw = input;
  if (raw.schemaVersion !== DECISION_EVIDENCE_SCHEMA_VERSION) invalid();
  if (!token(raw.evidenceId) || !token(raw.idempotencyKey)) invalid();
  if (!token(raw.runId) || !token(raw.projectId) || !token(raw.scenarioId)) invalid();
  if (trusted.trustedProjectId !== void 0 && trusted.trustedProjectId !== raw.projectId) invalid();
  const target = parseTarget(raw.target);
  const knowledgeRef = parseKnowledgeRef(raw.knowledgeRef);
  if (!DECISION_VALUES.includes(raw.decision)) invalid();
  if (!DECISION_REASON_CODES.includes(raw.reasonCode)) invalid();
  const rationale = safeFreeText(raw.rationale, limit);
  const nextRoundCheck = parseNextRoundCheck(raw.nextRoundCheck);
  const usageEvents = parseUsageEvents(raw.usageEvents);
  if (raw.correctionId !== void 0 && !token(raw.correctionId)) invalid();
  if (!timestamp(raw.observedAt)) invalid();
  if (Date.parse(raw.observedAt) > clock) invalid();
  if (!token(raw.sourceEventId)) invalid();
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
  if (!isPlain(value) || !exactKeys(value, ["evidenceId", "plannedRoundId", "criterionId", "outcome", "receiptId", "observedAt"]))
    invalid();
  if (!token(value.evidenceId) || !token(value.plannedRoundId) || !token(value.criterionId) || !token(value.receiptId))
    invalid();
  if (!NEXT_ROUND_OUTCOMES.includes(value.outcome)) invalid();
  if (!timestamp(value.observedAt)) invalid();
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

// src/feedback/feedback-inbox.ts
import { createHash as createHash6 } from "node:crypto";
var FEEDBACK_INBOX_INVALID = "FEEDBACK_INBOX_INVALID";
var INBOX_PAYLOAD_CONFLICT = "INBOX_PAYLOAD_CONFLICT";
var TOKEN2 = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var CANONICAL_MAX = 65536;
function invalid2() {
  throw new Error(FEEDBACK_INBOX_INVALID);
}
function isPlain2(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function token2(value) {
  return typeof value === "string" && TOKEN2.test(value);
}
function canonical2(value) {
  if (value === void 0 || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint")
    invalid2();
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? invalid2();
  if (Array.isArray(value)) return `[${value.map(canonical2).join(",")}]`;
  if (!isPlain2(value)) invalid2();
  const keys2 = Object.keys(value).sort();
  return `{${keys2.map((key) => `${JSON.stringify(key)}:${canonical2(value[key])}`).join(",")}}`;
}
function inboxPayloadDigest(payload) {
  const text2 = canonical2(payload);
  if (text2.length > CANONICAL_MAX) invalid2();
  return createHash6("sha256").update(text2).digest("hex");
}
function parseFeedbackInboxDelivery(value) {
  if (!isPlain2(value)) invalid2();
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set(["eventId", "idempotencyKey", "sourceService", "projectId", "payload"]);
  if (own.some((key) => typeof key !== "string" || !allowed.has(key))) invalid2();
  if (!token2(value.eventId) || !token2(value.idempotencyKey) || !token2(value.sourceService)) invalid2();
  if (value.projectId !== void 0 && !token2(value.projectId)) invalid2();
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

// src/retrieval/learning-role-resolver.ts
var tenantValueOf = (value) => typeof value === "string" && value.trim() !== "" ? value : "default";
function bindingTenantMatches(binding2, request) {
  if (!binding2 || typeof binding2 !== "object") return false;
  return tenantValueOf(binding2.orgId) === tenantValueOf(request.orgId) && tenantValueOf(binding2.region) === tenantValueOf(request.region);
}

// src/feedback/correction-delivery.ts
var CORRECTION_DELIVERY_UNWIRED = "CORRECTION_DELIVERY_UNWIRED";
var CORRECTION_DELIVERY_FORBIDDEN = "CORRECTION_DELIVERY_FORBIDDEN";
var CORRECTION_FACT_INVALID = "CORRECTION_FACT_INVALID";
var CORRECTION_FACT_NOT_PERSISTED = "CORRECTION_FACT_NOT_PERSISTED";
var DECISION_EVIDENCE_FORBIDDEN = "DECISION_EVIDENCE_FORBIDDEN";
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
var isPlain3 = (value) => !!value && typeof value === "object" && !Array.isArray(value);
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
  const invalid6 = () => {
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  };
  if (!isPlain3(payload)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  const keys2 = Object.keys(payload);
  if (keys2.some((key) => !FACT_KEYS.includes(key))) invalid6();
  const text2 = (key) => {
    const value = payload[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (text2("schemaVersion") !== "decision-evidence/v1") invalid6();
  if (text2("state") !== "PENDING_DELIVERY") invalid6();
  if (payload.effect !== void 0 && payload.effect !== "NOT_PROVEN") invalid6();
  const targetRaw = payload.target;
  if (!isPlain3(targetRaw)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (!isPlain3(payload.scope)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (Object.keys(targetRaw).some((key) => !["objectType", "businessObjectId", "version", "revision", "sha256"].includes(key)))
    invalid6();
  const targetText = (key) => {
    const value = targetRaw[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (targetText("objectType") !== "artifact") invalid6();
  const revision = targetRaw.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  return {
    correctionMessageId: text2("outboxMessageId"),
    idempotencyKey: text2("idempotencyKey"),
    runId: text2("runId"),
    projectId: text2("projectId"),
    target: {
      objectType: targetText("objectType"),
      businessObjectId: targetText("businessObjectId"),
      version: targetText("version"),
      revision,
      sha256: targetText("sha256")
    },
    scope: payload.scope,
    reasonCode: text2("reasonCode"),
    evidenceDigest: text2("evidenceDigest"),
    operatorRef: text2("operatorRef"),
    confirmedAt: text2("confirmedAt"),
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
  if (isPlain3(input) && "correctionMessageId" in input) {
    const keys2 = Object.keys(input);
    if (keys2.some((key) => !RECORD_KEYS.includes(key)))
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
function verifyCorrectionDeliveryAssociation(principal, envelopeProjectId, fact, trusted) {
  if (principal.kind !== "service" || !isNonEmptyString(principal.actorId))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (envelopeProjectId !== void 0 && envelopeProjectId !== fact.projectId)
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (trusted.resolveRun === void 0) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const resolved = trusted.resolveRun(fact.runId);
  if (!resolved || typeof resolved !== "object") throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === "object" ? resolved.context : void 0;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region };
  if (!bindingTenantMatches(tenantView, { orgId: principal.orgId ?? "", region: principal.region ?? "" }))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const registeredProject = context !== void 0 ? context.projectId : resolved.projectId;
  if (registeredProject !== void 0 && registeredProject !== fact.projectId)
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
}
function verifyCorrectionDeliveryScope(principal, envelopeProjectId, runId, trusted) {
  if (principal.kind !== "service" || !isNonEmptyString(principal.actorId))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (!isNonEmptyString(envelopeProjectId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (trusted.resolveRun === void 0) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  if (!isNonEmptyString(runId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const resolved = trusted.resolveRun(runId);
  if (!resolved || typeof resolved !== "object") throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === "object" ? resolved.context : void 0;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region };
  if (!bindingTenantMatches(tenantView, { orgId: principal.orgId ?? "", region: principal.region ?? "" }))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const registeredProject = context !== void 0 ? context.projectId : resolved.projectId;
  if (registeredProject !== envelopeProjectId) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
}
function rawPayloadRunId(payload) {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload.runId : void 0;
}
function deliverCorrectionInbox(port, principal, delivery, trusted = {}) {
  if (port === void 0 || typeof port.feedbackInboxApply !== "function" || typeof port.recordCorrectionFact !== "function")
    throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const parsed = parseFeedbackInboxDelivery(delivery);
  if (parsed.sourceService !== "platform-control") throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (!isNonEmptyString(parsed.projectId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  verifyCorrectionDeliveryScope(principal, parsed.projectId, rawPayloadRunId(parsed.payload), trusted);
  const envelopeProjectId = parsed.projectId;
  const declaredEffect = (value) => value && typeof value === "object" && "effect" in value ? value.effect : void 0;
  const requireNotProven = (stored) => {
    if (declaredEffect(stored) !== void 0 && declaredEffect(stored) !== "NOT_PROVEN")
      throw new Error(CORRECTION_FACT_INVALID);
    const nested = stored && typeof stored === "object" ? stored.record : void 0;
    if (declaredEffect(nested) !== void 0 && declaredEffect(nested) !== "NOT_PROVEN")
      throw new Error(CORRECTION_FACT_INVALID);
  };
  let factRecorded = false;
  let parsedFact;
  const result = port.feedbackInboxApply(delivery, (payload) => {
    const fact = parseCorrectionFact(payload);
    verifyCorrectionDeliveryAssociation(principal, envelopeProjectId, fact, trusted);
    parsedFact = fact;
    const stored = port.recordCorrectionFact(fact);
    if (stored === void 0 || stored === null) throw new Error(CORRECTION_FACT_NOT_PERSISTED);
    requireNotProven(stored);
    factRecorded = true;
  });
  const applied2 = result.state === "APPLIED";
  if (applied2 && result.duplicate !== true && !factRecorded) throw new Error(CORRECTION_FACT_NOT_PERSISTED);
  if (applied2 && result.duplicate === true && !factRecorded) {
    if (typeof port.verifyCorrectionFact !== "function") throw new Error(CORRECTION_DELIVERY_UNWIRED);
    const fact = parsedFact ?? parseCorrectionFact(parsed.payload);
    verifyCorrectionDeliveryAssociation(principal, envelopeProjectId, fact, trusted);
    const verified = port.verifyCorrectionFact(fact);
    if (!verified || typeof verified !== "object" || verified.verified !== true)
      throw new Error(CORRECTION_FACT_NOT_PERSISTED);
    requireNotProven(verified.record ?? verified);
  }
  const ack = {
    eventId: result.eventId,
    idempotencyKey: result.idempotencyKey,
    accepted: applied2,
    effect: "NOT_PROVEN",
    ...result.duplicate === true ? { duplicate: true } : {}
  };
  if (!applied2) ack.errorCode = result.errorCode ?? INBOX_PAYLOAD_CONFLICT;
  return ack;
}
function submitExplicitDecisionEvidence(port, principal, input, trusted = {}) {
  if (port === void 0 || typeof port.decisionEvidenceSubmit !== "function")
    throw new Error(CORRECTION_DELIVERY_UNWIRED);
  if (!["operator", "service"].includes(principal.kind ?? "") || !isNonEmptyString(principal.actorId))
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!isNonEmptyString(trusted.trustedRole)) throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!isPlain3(input) || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.runId))
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (trusted.resolveRun === void 0) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const resolved = trusted.resolveRun(input.runId);
  if (!resolved || typeof resolved !== "object") throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === "object" ? resolved.context : void 0;
  if (context === void 0) throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!bindingTenantMatches(context, { orgId: principal.orgId ?? "", region: principal.region ?? "" }) || context.projectId !== input.projectId)
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  return port.decisionEvidenceSubmit(input, {
    trustedRole: trusted.trustedRole,
    trustedProjectId: context.projectId,
    ...isNonEmptyString(principal.region) ? { trustedRegion: principal.region } : {}
  });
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
  const keys2 = Object.keys(record).filter((key) => record[key] !== void 0).sort();
  return `{${keys2.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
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
function isPlain4(value) {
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
    const item = isPlain4(raw) ? raw : invalid3();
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
  correction_id, retracts_evidence_id, observed_at, source_event_id, state`;
function evidenceParams(record, retractsEvidenceId) {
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
    record.state
  ];
}
function storeRecord(conn, record, retractsEvidenceId) {
  const existing = conn.query(
    "SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE",
    [record.idempotencyKey]
  )[0];
  if (existing !== void 0 && existing !== null) {
    const held = rowToRecord2(existing);
    if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid3();
    if (contentFingerprint(held) !== contentFingerprint(record))
      throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
    return { record: held, duplicate: true };
  }
  if (conn.query("SELECT 1 AS present FROM knowledge_decision_evidence WHERE evidence_id = ?", [record.evidenceId]).length > 0)
    invalid3();
  conn.execute(
    `INSERT INTO knowledge_decision_evidence(${EVIDENCE_COLUMNS}) VALUES(${EVIDENCE_COLUMNS.split(",").map(() => "?").join(",")})`,
    evidenceParams(record, retractsEvidenceId)
  );
  return { record, duplicate: false };
}
function verifyKnowledge(resolver, record) {
  if (!resolver) return;
  const authoritative = resolver(record.knowledgeRef.entryId);
  if (!authoritative) invalid3();
  if (authoritative.revision !== record.knowledgeRef.revision || authoritative.contentDigest.toLowerCase() !== record.knowledgeRef.contentDigest || authoritative.scope !== record.knowledgeRef.scope) invalid3();
}
function verifyArchivedKnowledge(conn, ref, trustedRegion) {
  const orgId = conn.instanceOrgId ?? "";
  if (trustedRegion !== void 0) {
    const rows = conn.query(
      "SELECT digest, scope FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?",
      [ref.entryId, ref.revision, orgId, trustedRegion]
    );
    if (rows.length > 0) {
      for (const row of rows) {
        if (String(row.digest).toLowerCase() !== ref.contentDigest) invalid3();
        if (String(row.scope) !== ref.scope) invalid3();
      }
      return;
    }
    const legacyRows = conn.query(
      "SELECT digest, scope FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=''",
      [ref.entryId, ref.revision, orgId]
    );
    if (legacyRows.length !== 1) invalid3();
    if (String(legacyRows[0].digest).toLowerCase() !== ref.contentDigest) invalid3();
    if (String(legacyRows[0].scope) !== ref.scope) invalid3();
    return;
  }
  const candidates = conn.query(
    "SELECT digest, scope FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=?",
    [ref.entryId, ref.revision, orgId]
  );
  if (candidates.length !== 1) invalid3();
  if (String(candidates[0].digest).toLowerCase() !== ref.contentDigest) invalid3();
  if (String(candidates[0].scope) !== ref.scope) invalid3();
}
function submitEvidence(conn, input, options, resolver) {
  return conn.transaction(() => {
    if (!isPlain4(input)) invalid3();
    const withId = input.evidenceId === void 0 ? { ...input, evidenceId: randomUUID4() } : input;
    const record = validateDecisionEvidence(withId, options);
    if (record.state !== "ACTIVE") invalid3();
    const existing = conn.query(
      "SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE",
      [record.idempotencyKey]
    )[0];
    if (existing !== void 0 && existing !== null) {
      const held = rowToRecord2(existing);
      if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid3();
      if (contentFingerprint(held) !== contentFingerprint(record))
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      verifyArchivedKnowledge(conn, held.knowledgeRef, options.trustedRegion);
      return { record: held, duplicate: true };
    }
    verifyKnowledge(resolver, record);
    return storeRecord(conn, record);
  });
}
function retractEvidence(conn, evidenceId, input, options) {
  return conn.transaction(() => {
    const originalRow = conn.query("SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE", [evidenceId])[0];
    if (originalRow === void 0 || originalRow === null) invalid3();
    const original = rowToRecord2(originalRow);
    const trustedRole = options.trustedRole;
    if (typeof trustedRole !== "string" || trustedRole !== original.roleId) invalid3();
    const trustedProjectId = options.trustedProjectId;
    if (trustedProjectId !== void 0 && trustedProjectId !== original.projectId) invalid3();
    if (!isPlain4(input)) invalid3();
    if (!exactKeys(input, ["idempotencyKey", "sourceEventId", "observedAt"], ["rationale", "correctionId"])) invalid3();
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
    verifyArchivedKnowledge(conn, record.knowledgeRef, options.trustedRegion);
    return storeRecord(conn, record, evidenceId);
  });
}
function recordNextRoundReceipt(conn, receiptValue) {
  return conn.transaction(() => {
    const receipt = parseReceipt(receiptValue);
    const row = conn.query("SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE", [receipt.evidenceId])[0];
    if (row === void 0 || row === null) invalid3();
    const record = rowToRecord2(row);
    if (record.nextRoundCheck.plannedRoundId !== receipt.plannedRoundId || record.nextRoundCheck.criterionId !== receipt.criterionId) invalid3();
    if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) invalid3();
    const existing = conn.query(
      "SELECT outcome, receipt_id, observed_at FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ? FOR UPDATE",
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId]
    )[0];
    if (existing !== void 0 && existing !== null) {
      if (asString(existing.outcome) !== receipt.outcome || asString(existing.receipt_id) !== receipt.receiptId || asString(existing.observed_at) !== receipt.observedAt)
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      return receipt;
    }
    conn.execute(
      "INSERT INTO knowledge_decision_receipt(evidence_id, planned_round_id, criterion_id, outcome, receipt_id, observed_at) VALUES(?,?,?,?,?,?)",
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId, receipt.outcome, receipt.receiptId, receipt.observedAt]
    );
    return receipt;
  });
}
function fetchRecords(conn, filter) {
  const { clause, params } = filterWhere(filter);
  return conn.query(`SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence${clause} ORDER BY created_at, evidence_id`, params).map(rowToRecord2);
}
function effectView(conn, filter = {}) {
  const retractedIds = new Set(
    conn.query("SELECT DISTINCT retracts_evidence_id AS id FROM knowledge_decision_evidence WHERE retracts_evidence_id IS NOT NULL").map((row) => asString(row.id))
  );
  return fetchRecords(conn, filter).map((record) => {
    const receiptRow = conn.query(
      "SELECT outcome, receipt_id, observed_at FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ?",
      [record.evidenceId, record.nextRoundCheck.plannedRoundId, record.nextRoundCheck.criterionId]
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
    const improved = !isRetracted && record.decision === "ADOPTED" && receipt !== null && receipt.outcome === "IMPROVED";
    const notImproved = !isRetracted && record.decision === "ADOPTED" && receipt !== null && receipt.outcome === "NOT_IMPROVED";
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
function getEvidence(conn, evidenceId) {
  const row = conn.query(`SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence WHERE evidence_id = ?`, [evidenceId])[0];
  return row === void 0 || row === null ? void 0 : rowToRecord2(row);
}
function queryEvidence(conn, filter = {}) {
  return fetchRecords(conn, filter);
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
var SHA2562 = /^[a-f0-9]{64}$/i;
var ISO_TIME2 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
var ABSOLUTE_PATH2 = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
var CONTROL_CHARS2 = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
function schemaInvalid() {
  throw new Error(PATTERN_SCHEMA_INVALID);
}
function isPlain5(value) {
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
function token3(value) {
  return typeof value === "string" && TOKEN3.test(value);
}
function positiveInteger2(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function timestamp2(value) {
  return typeof value === "string" && value.length <= 40 && ISO_TIME2.test(value) && !Number.isNaN(Date.parse(value));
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
  if (!isPlain5(value) || !exactKeys2(value, ["orgId", "regionId", "projectId", "shared", "sceneId", "roleScope"]))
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
  if (!isPlain5(value)) schemaInvalid();
  const keys2 = Object.keys(value);
  if (keys2.length === 0 || keys2.length > PATTERN_CONDITION_KEYS.length) schemaInvalid();
  const out = {};
  for (const key of keys2) {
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
    if (!isPlain5(raw) || !exactKeys2(raw, ["evidenceId", "digest"])) schemaInvalid();
    if (!token3(raw.evidenceId) || typeof raw.digest !== "string" || !SHA2562.test(raw.digest)) schemaInvalid();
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
    if (!isPlain5(raw) || !exactKeys2(raw, ["patternId", "revision"])) schemaInvalid();
    if (!token3(raw.patternId) || !positiveInteger2(raw.revision)) schemaInvalid();
    if (out.some((held) => held.patternId === raw.patternId && held.revision === raw.revision)) schemaInvalid();
    out.push(Object.freeze({ patternId: raw.patternId, revision: raw.revision }));
  }
  return Object.freeze(out);
}
function parseCorrectionMapping(value, evidenceIds) {
  if (!isPlain5(value) || !exactKeys2(value, ["field", "from", "to", "reasonCode", "evidenceRef"])) schemaInvalid();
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
    if (!isPlain5(raw) || !exactKeys2(raw, ["input", "expected"])) schemaInvalid();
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
  if (!isPlain5(value)) schemaInvalid();
  if (value.schemaVersion === void 0) schemaInvalid();
  if (value.schemaVersion !== EXPERIENCE_PATTERN_SCHEMA_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  if (!exactKeys2(value, REQUIRED_KEYS2)) schemaInvalid();
  if (!token3(value.patternId) || !positiveInteger2(value.revision)) schemaInvalid();
  const sourceCaseIds = stringList(value.sourceCaseIds, PATTERN_LIST_MAX, true);
  if (sourceCaseIds.some((id) => !token3(id))) schemaInvalid();
  const scope = parseScope(value.scope);
  if (!PATTERN_RISK_LEVELS.includes(value.riskLevel)) schemaInvalid();
  const condition = parseCondition(value.condition);
  const why = boundedText(value.why, PATTERN_TEXT_MAX);
  const how = boundedText(value.how, PATTERN_TEXT_MAX);
  const counterexamples = stringList(value.counterexamples, PATTERN_LIST_MAX, true);
  const invalidWhen = stringList(value.invalidWhen, PATTERN_LIST_MAX, true);
  if (!timestamp2(value.validFrom) || !timestamp2(value.expiresAt)) schemaInvalid();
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
function conditionOverlap(a, b) {
  return PATTERN_CONDITION_KEYS.some((key) => a[key] !== void 0 && b[key] !== void 0 && a[key] === b[key]);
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
  if (!isPlain5(pattern)) schemaInvalid();
  const against = [];
  let explicit = false;
  for (const active of activePatterns) {
    if (!isPlain5(active) || active.status !== "ACTIVE") continue;
    if (active.patternId === pattern.patternId && active.revision === pattern.revision) continue;
    const candidate = active;
    if (explicitConflict(pattern, candidate)) {
      explicit = true;
      against.push(Object.freeze({ patternId: candidate.patternId, revision: candidate.revision }));
    } else if (isPlain5(candidate.scope) && isPlain5(candidate.condition) && sameTopic(pattern, candidate)) {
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
  return Object.freeze({
    pattern: Object.freeze({ ...pattern, status: "CANDIDATE" }),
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
  if (!isPlain5(value)) schemaInvalid();
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = clonePlain(item);
  return Object.freeze(out);
}
function toLegacyView(record) {
  if (!isPlain5(record)) schemaInvalid();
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

// src/pg/store/experience-pattern.ts
var PATTERN_REVISION_CONFLICT = "PATTERN_REVISION_CONFLICT";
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
function rowToPattern(row) {
  const scope = {
    orgId: asString2(row.scope_org_id),
    regionId: asString2(row.scope_region_id),
    projectId: asString2(row.scope_project_id),
    shared: row.scope_shared === true,
    sceneId: asString2(row.scope_scene_id),
    roleScope: jsonValue(row.role_scope)
  };
  const correctionMapping = jsonValue(row.correction_mapping);
  return {
    schemaVersion: asString2(row.schema_version),
    patternId: asString2(row.pattern_id),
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
var PATTERN_COLUMNS = `schema_version, pattern_id, revision, source_case_ids, scope_org_id, scope_region_id,
  scope_project_id, scope_shared, scope_scene_id, role_scope, risk_level, condition, why, how,
  counterexamples, invalid_when, valid_from, expires_at, evidence_refs, conflicts_with,
  correction_mapping, validation_strategy, limitations, synthetic_cases, status, legacy`;
function patternParams(pattern, legacy) {
  return [
    pattern.schemaVersion,
    pattern.patternId,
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
  const keys2 = Object.keys(value).sort();
  return `{${keys2.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
function insertPattern(conn, input) {
  return conn.transaction(() => {
    const pattern = parseExperiencePatternV1(input);
    const existing = conn.query(
      "SELECT * FROM knowledge_experience_patterns WHERE pattern_id = ? AND revision = ? FOR UPDATE",
      [pattern.patternId, pattern.revision]
    )[0];
    if (existing !== void 0 && existing !== null) {
      const held = rowToPattern(existing);
      if (canonicalJson(held) !== canonicalJson(pattern)) throw new Error(PATTERN_REVISION_CONFLICT);
      return { record: held, duplicate: true };
    }
    conn.execute(
      `INSERT INTO knowledge_experience_patterns(${PATTERN_COLUMNS}) VALUES(${PATTERN_COLUMNS.split(",").map(() => "?").join(",")})`,
      patternParams(pattern, false)
    );
    return { record: pattern, duplicate: false };
  });
}
function listPatterns(conn, filter = {}) {
  const clauses = [];
  const params = [];
  const columns = {
    patternId: "pattern_id",
    sceneId: "scope_scene_id",
    projectId: "scope_project_id",
    orgId: "scope_org_id",
    regionId: "scope_region_id",
    status: "status"
  };
  for (const [key, column] of Object.entries(columns)) {
    const value = filter[key];
    if (value === void 0) continue;
    clauses.push(`${column} = ?`);
    params.push(value);
  }
  const clause = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  return conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns${clause} ORDER BY pattern_id, revision`,
    params
  ).map((row) => row.schema_version === EXPERIENCE_PATTERN_VERSION ? rowToPattern(row) : toLegacyView({ ...row, source_case_ids: jsonValue(row.source_case_ids) }));
}
function conflictCheck(conn, input) {
  const pattern = parseExperiencePatternV1(input);
  const active = conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns WHERE status = 'ACTIVE' ORDER BY pattern_id, revision`
  ).map(rowToPattern);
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
    const keys2 = [...parseNameValues(row.names), ...parseAliasValues(row.aliases), termId].map(termKey);
    result.push({ namespace: String(row.namespace), termId, dimension: String(row.dimension), keys: keys2 });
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
import { randomUUID as randomUUID5 } from "node:crypto";
function profileError3(code, message) {
  return Object.assign(new Error(message), { code });
}
var CORRECTION_PLUGIN_ID = "project-profile";
var CORRECTION_PROJECTION_VERSION = "profile-correction-v1";
function correctionInputDigest(baseRevision, field, value, evidence) {
  return digest({ baseRevision, field, value, evidence });
}
function existingCorrection(conn, projectId, revision) {
  const audit = conn.query(
    "SELECT sequence FROM profile_audit WHERE project_id=? AND revision=? AND action='correct' ORDER BY sequence DESC LIMIT 1",
    [projectId, revision]
  )[0];
  const learning = conn.query("SELECT case_id FROM learning_cases WHERE event_id=?", [`profile-correction:${projectId}:${revision}`])[0];
  return {
    projectId,
    revision,
    auditSequence: audit ? Number(audit.sequence) : 0,
    learningCaseId: learning && String(learning.case_id) !== "" ? String(learning.case_id) : ""
  };
}
function insertLearningCase(conn, input, eventId, inputDigest, now) {
  const sourceEvent = {
    eventId,
    contributor: input.actor,
    projectionVersion: CORRECTION_PROJECTION_VERSION,
    kind: "business.clarified",
    runId: eventId,
    inputDigest
  };
  conn.execute(
    "INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at,role_id,scenario,role_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)",
    [
      randomUUID5(),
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
    ]
  );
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
    const eventId = `profile-correction:${input.projectId}:${nextRevision}`;
    insertLearningCase(conn, input, eventId, inputDigest, now);
    const learning = conn.query("SELECT case_id FROM learning_cases WHERE event_id=?", [eventId])[0];
    if (!learning || typeof learning.case_id !== "string" || !learning.case_id) throw profileError3("PROFILE_LEARNING_SIGNAL_MISSING", "\u5B66\u4E60\u4FE1\u53F7\u5199\u5165\u5931\u8D25");
    return {
      projectId: input.projectId,
      revision: nextRevision,
      auditSequence,
      learningCaseId: learning.case_id
    };
  });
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

// src/pg/store/triage.ts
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
function triageDecisionUpsert(conn, record) {
  conn.execute(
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
       decided_at=excluded.decided_at`,
    [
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
    ]
  );
}
function triageDecisionGet(conn, caseId) {
  const row = conn.query("SELECT * FROM knowledge_triage_decisions WHERE case_id=?", [caseId])[0];
  return row ? decodeTriageDecision(row) : void 0;
}

// src/pg/store/change-impact.ts
import { randomUUID as randomUUID6 } from "node:crypto";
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
      impactId: randomUUID6(),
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
        requestId: randomUUID6(),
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

// src/pg/store/business-owners.ts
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
  closed = false;
  transactionDepth = 0;
  /** 写者租约：本实例的 owner 标识（writer_lease.owner）与是否持有租约（接管/已释放时不持有）。 */
  leaseOwner = randomUUID7();
  leaseHeld = false;
  /** 库外锚点面的进程内状态（sink / 装配期问题码 / 库标识缓存），由 anchors 域读写。 */
  anchorState = {};
  constructor(options = {}) {
    const connectionString = resolvePgConnectionString(options);
    this.connectionString = connectionString;
    const pgPath = resolvePgModulePath(options.pgModulePath);
    this.auditRetryLimit = options.auditRetryLimit ?? 50;
    this.bridgeTimeoutMs = options.bridgeTimeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
    this.db = new PgWorkerBridge(pgPath, connectionString);
    this.conn = {
      query: (sql, params) => this.query(sql, params),
      execute: (sql, params) => this.execute(sql, params),
      transaction: (action2) => this.transaction(action2),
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
  transaction(action2) {
    const { storeId, startProblem } = this.anchorState;
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      const anchorMark = (this.anchorState.pending ?? []).length;
      this.db.call("savepoint", { name: savepoint });
      this.transactionDepth++;
      try {
        const result = action2();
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
      const result = action2();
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
  /** CR02：受信知识解析器——本库真实修订查询（coreCrud.get 最新修订），命名空间贯穿服务端权威 org+region：
   *  org 只取连接实例组织（conn.instanceOrgId，未绑定/旧行归 '' 命名空间）；region 只取服务端受信
   *  options.trustedRegion（请求体/客户端自报 region 由封闭校验拒绝）。同 org 多区域同 ID 各自独立，
   *  绝不跨区取最高版；无受信 region 的旧调用仅在同组织内该条目区域唯一（唯一可证明）时兼容，
   *  多区域并存=歧义，返回 undefined 由 verifyKnowledge 以 DECISION_EVIDENCE_INVALID 拒绝。
   *  scope 只认 shared/plugin/project（与 DECISION_KNOWLEDGE_SCOPES 同表）；查无绝不默认通过。 */
  knowledgeResolver(options) {
    return (entryId) => {
      const orgId = this.conn.instanceOrgId ?? "";
      const trustedRegion = options?.trustedRegion;
      if (trustedRegion !== void 0) {
        const record2 = get(this.conn, entryId, void 0, { orgId, region: trustedRegion });
        return record2 ? { revision: record2.revision, contentDigest: record2.contentDigest, scope: record2.scope } : void 0;
      }
      const regions = this.conn.query(
        "SELECT DISTINCT COALESCE(region,'') AS region FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=?",
        [entryId, orgId]
      );
      if (regions.length !== 1) return void 0;
      const onlyRegion = regions[0];
      if (onlyRegion === void 0 || onlyRegion === null) return void 0;
      const record = get(this.conn, entryId, void 0, { orgId, region: String(onlyRegion.region) });
      return record ? { revision: record.revision, contentDigest: record.contentDigest, scope: record.scope } : void 0;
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
  /** EL-09 下一轮验证回执：同键同内容幂等返回，异内容 IDEMPOTENCY_KEY_REUSED；效果只在决策+回执齐备时可查。 */
  decisionEvidenceReceipt(receipt) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return recordNextRoundReceipt(this.conn, receipt);
  }
  decisionEvidenceGet(evidenceId) {
    return getEvidence(this.conn, evidenceId);
  }
  decisionEvidenceQuery(filter = {}) {
    return queryEvidence(this.conn, filter);
  }
  /** EL-09 效果视图：RETRIEVED/USED 独立留存不推导效果；无回执/撤回一律 NOT_PROVEN。 */
  decisionEvidenceEffectView(filter = {}) {
    return effectView(this.conn, filter);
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
  /** EL-10 经验模式查询（只读；异版本行经 toLegacyView 只读展示，不补默认共享字段、不升级状态）。 */
  experiencePatternList(filter = {}) {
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
  releasePointerSwitch(pluginId, tenant, releaseId, manifestDigest2, expectedVersion) {
    return releasePointerSwitch(this.conn, pluginId, tenant, releaseId, manifestDigest2, expectedVersion);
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
  /** 转发到 learning.learningCaseGet；合同说明见该文件同名函数。 */
  learningCaseGet(caseId) {
    return learningCaseGet(this.conn, caseId);
  }
  /** 转发到 learning.learningCaseInsert；合同说明见该文件同名函数。 */
  learningCaseInsert(record) {
    return learningCaseInsert(this.conn, record);
  }
  /** 转发到 learning.learningCaseByEventKey；合同说明见该文件同名函数。 */
  learningCaseByEventKey(tenant, pluginId, eventId, hypothesisKey) {
    return learningCaseByEventKey(this.conn, tenant, pluginId, eventId, hypothesisKey);
  }
  /** 转发到 learning.learningCaseUpdateStatus；合同说明见该文件同名函数。 */
  learningCaseUpdateStatus(caseId, status, proposal, decision) {
    return learningCaseUpdateStatus(this.conn, caseId, status, proposal, decision);
  }
  /** 转发到 learning.learningCaseProjectStats；合同说明见该文件同名函数。 */
  learningCaseProjectStats(tenant, pluginId, status, projectId) {
    return learningCaseProjectStats(this.conn, tenant, pluginId, status, projectId);
  }
  /** 转发到 learning.learningCasesList；合同说明见该文件同名函数。 */
  learningCasesList(tenant, pluginId, options = {}) {
    return learningCasesList(this.conn, tenant, pluginId, options);
  }
  /** 转发到 learning.learningCasesByRun；合同说明见该文件同名函数。 */
  learningCasesByRun(tenant, pluginId, runId, options) {
    return learningCasesByRun(this.conn, tenant, pluginId, runId, options);
  }
  /** 转发到 learning.learningProposalGet；合同说明见该文件同名函数。 */
  learningProposalGet(tenant, idempotencyKey) {
    return learningProposalGet(this.conn, tenant, idempotencyKey);
  }
  /** 转发到 learning.learningProposalInsert；合同说明见该文件同名函数。 */
  learningProposalInsert(input) {
    return learningProposalInsert(this.conn, input);
  }
  /** 转发到 misc.nextBindingEpoch；合同说明见该文件同名函数。 */
  nextBindingEpoch(releaseVersion) {
    return nextBindingEpoch(this.conn, releaseVersion);
  }
  /** 转发到 misc.revalidationOpenTargets；合同说明见该文件同名函数。 */
  revalidationOpenTargets(keys2) {
    return revalidationOpenTargets(this.conn, keys2);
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
  /** 转发到 search.ftsPage；合同说明见该文件同名函数。 */
  ftsPage(match, states, pluginId, projectId, facets, offset, limit, tenant) {
    return ftsPage(this.conn, match, states, pluginId, projectId, facets, offset, limit, tenant);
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
  setSeedState(pluginId, knowledgeId, digest3, packageVersion) {
    return setSeedState(this.conn, pluginId, knowledgeId, digest3, packageVersion);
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
  /** 转发到 projections.projection；合同说明见该文件同名函数。 */
  projection(key) {
    return projection(this.conn, key);
  }
  /** 转发到 projections.projectionsFor；合同说明见该文件同名函数。 */
  projectionsFor(pluginId, limit, outcome, scope) {
    return projectionsFor(this.conn, pluginId, limit, outcome, scope);
  }
  /** 转发到 projections.recordProjection；合同说明见该文件同名函数。 */
  recordProjection(value) {
    return recordProjection(this.conn, value);
  }
  /** 转发到 projections.claimProjection；合同说明见该文件同名函数。 */
  claimProjection(projectionKey, claimant, claimedAt, scope) {
    return claimProjection(this.conn, projectionKey, claimant, claimedAt, scope);
  }
  /** 转发到 projections.projectionMetrics；合同说明见该文件同名函数。 */
  projectionMetrics(pluginId, scope) {
    return projectionMetrics(this.conn, pluginId, scope);
  }
  // ---------- 服务面补齐（WP-A）：SQLite 口 KnowledgeStore 其余被服务依赖的成员 ----------
  /** 转发到 usageFacts.usageFactRecord；合同说明见该文件同名函数（KNW-13）。 */
  usageFactRecord(fact) {
    return usageFactRecord(this.conn, fact);
  }
  /** 转发到 usageFacts.learningBudgetGate；SQLite 口签名是 (scopeId, totalCases, capPct=20)，此处保持同形。 */
  learningBudgetGate(scopeId, totalCases, capPct = 20) {
    return learningBudgetGate(this.conn, { scopeId, totalCases, capPct });
  }
  /** 转发到 retrievalCalls.retrievalCallRecord；合同说明见该文件同名函数（KNW-23）。 */
  retrievalCallRecord(call, tenant) {
    return retrievalCallRecord(this.conn, call, tenant);
  }
  /** 转发到 retrievalCalls.retrievalCallsFor；合同说明见该文件同名函数（KNW-23）。 */
  retrievalCallsFor(runId, tenant) {
    return retrievalCallsFor(this.conn, runId, tenant);
  }
  /** 转发到 triage.triageDecisionUpsert；合同说明见该文件同名函数（KNW-30）。 */
  triageDecisionUpsert(record) {
    return triageDecisionUpsert(this.conn, record);
  }
  /** 转发到 triage.triageDecisionGet；合同说明见该文件同名函数（KNW-30）。 */
  triageDecisionGet(caseId) {
    return triageDecisionGet(this.conn, caseId);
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
  /** 转发到 learning.learningCaseByKnowledgeId；合同说明见该文件同名函数（review 旧案回看）。 */
  learningCaseByKnowledgeId(knowledgeId, tenant) {
    return learningCaseByKnowledgeId(this.conn, knowledgeId, tenant);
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
var KnowledgeStore = class extends PgKnowledgeStore {
  /** 构造时收到的原始路径（store.path 合同不变：原样读回）。 */
  namespacePath;
  constructor(path2) {
    super({ connectionString: ensurePgKnowledgeDatabase(deriveKnowledgePgDatabase(path2)) });
    this.namespacePath = path2;
  }
  /** 库标识：返回构造时的原始路径字符串；派生的 PG 库名是内部实现细节。 */
  get path() {
    return this.namespacePath;
  }
};

// src/feedback/withdrawal-audit.ts
var ACTIVATION_CONTEXT_UNAVAILABLE = "ACTIVATION_CONTEXT_UNAVAILABLE";
var WITHDRAWAL_STATES = Object.freeze(["REVOKED", "SUPERSEDED", "CONFLICT"]);
var WITHDRAWAL_AUDIT_PAGE_LIMIT = 100;
var REVOCATION_BLOCKERS = Object.freeze({
  inputInvalid: "REEVALUATION_INPUT_INVALID",
  knowledgeMismatch: "ACCEPTANCE_KNOWLEDGE_MISMATCH",
  recordRevoked: "ACCEPTANCE_RECORD_REVOKED",
  recordInvalid: "ACCEPTANCE_REVOCATION_RECORD_INVALID",
  withdrawalFactMissing: "REEVALUATION_WITHDRAWAL_FACT_MISSING",
  formalInputMissing: "REEVALUATION_FORMAL_INPUT_MISSING",
  receiptSourceMissing: "REEVALUATION_RECEIPT_SOURCE_MISSING",
  receiptMismatch: "REEVALUATION_RECEIPT_MISMATCH",
  receiptNotActive: "REEVALUATION_RECEIPT_NOT_ACTIVE",
  sameVersion: "REEVALUATION_SAME_VERSION",
  versionMismatch: "REEVALUATION_VERSION_MISMATCH",
  scopeMissing: "REEVALUATION_SCOPE_MISSING",
  scopeMismatch: "REEVALUATION_SCOPE_MISMATCH",
  digestMissing: "REEVALUATION_DIGEST_MISSING",
  digestMismatch: "REEVALUATION_DIGEST_MISMATCH",
  orderInvalid: "REEVALUATION_ORDER_INVALID"
});
var isPlainRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
var isNonEmptyString2 = (value) => typeof value === "string" && value.trim() !== "";
var isWithdrawalState = (value) => typeof value === "string" && WITHDRAWAL_STATES.includes(value);
var textOf = (record, key) => {
  const value = record?.[key];
  return typeof value === "string" && value !== "" ? value : void 0;
};
var integerOf = (record, key) => {
  const value = record?.[key];
  return Number.isSafeInteger(value) && value >= 1 ? value : void 0;
};
function auditEventRowOf(value) {
  if (!isPlainRecord(value)) return void 0;
  const id = value.id;
  if (!Number.isSafeInteger(value.sequence) || value.sequence < 1) return void 0;
  if (!isNonEmptyString2(id)) return void 0;
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) return void 0;
  const operation = value.operation;
  if (!isNonEmptyString2(operation)) return void 0;
  const createdAt = value.createdAt;
  if (typeof createdAt !== "string") return void 0;
  return {
    sequence: value.sequence,
    id,
    revision: value.revision,
    operation,
    details: value.details,
    createdAt
  };
}
function readTenantAuditEvents(source, id, tenant) {
  const events = [];
  let offset = 0;
  let previousSequence;
  for (; ; ) {
    const page = source.recentEvents(id, offset, WITHDRAWAL_AUDIT_PAGE_LIMIT, { orgId: tenant.orgId, region: tenant.region });
    if (!Array.isArray(page) || page.length > WITHDRAWAL_AUDIT_PAGE_LIMIT) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    for (const raw of page) {
      const row = auditEventRowOf(raw);
      if (row === void 0 || row.id !== id) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      if (previousSequence !== void 0 && row.sequence >= previousSequence) {
        throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      }
      previousSequence = row.sequence;
      events.push(row);
    }
    if (page.length < WITHDRAWAL_AUDIT_PAGE_LIMIT) break;
    offset += page.length;
  }
  return events;
}
function createWithdrawalAuditEventsFor(source) {
  if (!source || typeof source.recentEvents !== "function") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  const snapshots = /* @__PURE__ */ new Map();
  return (id, revision, tenant) => {
    if (!isNonEmptyString2(id) || !Number.isSafeInteger(revision) || revision < 1 || !tenant || !isNonEmptyString2(tenant.orgId) || typeof tenant.region !== "string") {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const key = `${id}\0${tenant.orgId}\0${tenant.region}`;
    let events = snapshots.get(key);
    if (events === void 0) {
      events = readTenantAuditEvents(source, id, { orgId: tenant.orgId, region: tenant.region });
      snapshots.set(key, events);
    }
    return Object.freeze(events.filter((event2) => event2.revision === revision));
  };
}
function withdrawalAuditFactsOf(events, claim) {
  if (!Array.isArray(events) || !claim || !isNonEmptyString2(claim.knowledgeId) || !Number.isSafeInteger(claim.revision) || claim.revision < 1) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  const facts = [];
  for (const raw of events) {
    const row = auditEventRowOf(raw);
    if (row === void 0) continue;
    if (row.id !== claim.knowledgeId || row.revision !== claim.revision || !isWithdrawalState(row.operation)) continue;
    const details = isPlainRecord(row.details) ? row.details : void 0;
    const reason = textOf(details, "reason");
    const code = textOf(details, "code");
    const actorId = textOf(details, "actorId");
    const replacement = integerOf(details, "replacement");
    const replacementKnowledgeId = textOf(details, "replacementKnowledgeId");
    const replacementRevision = integerOf(details, "replacementRevision");
    facts.push({
      knowledgeId: row.id,
      revision: row.revision,
      state: row.operation,
      auditSequence: row.sequence,
      recordedAt: row.createdAt,
      ...reason !== void 0 ? { reason } : {},
      ...code !== void 0 ? { code } : {},
      ...actorId !== void 0 ? { actorId } : {},
      ...replacement !== void 0 ? { replacement } : {},
      ...replacementKnowledgeId !== void 0 ? { replacementKnowledgeId } : {},
      ...replacementRevision !== void 0 ? { replacementRevision } : {}
    });
  }
  return facts;
}

// src/feedback/activation-context.ts
var ACTIVATION_CONTEXT_INPUT_INVALID = "ACTIVATION_CONTEXT_INPUT_INVALID";
var ACTIVATION_CONTEXT_UNAVAILABLE2 = "ACTIVATION_CONTEXT_UNAVAILABLE";
var ACTIVATION_CONTEXT_RUN_UNAUTHORIZED = "ACTIVATION_CONTEXT_RUN_UNAUTHORIZED";
var REVOKED_STATES = Object.freeze(["REVOKED", "SUPERSEDED", "CONFLICT"]);
var isNonEmptyString3 = (value) => typeof value === "string" && value.trim() !== "";
var pickText = (record, key) => {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : void 0;
};
function validateActivationContextInput(input) {
  if (!input || typeof input !== "object") throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString3(input.knowledgeId)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString3(input.runId) || input.runId === "scoring") throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString3(input.orgId)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
}
function assertAuthorizedActivationRun(resolveRun, input) {
  if (typeof resolveRun !== "function") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
  const resolved = resolveRun(input.runId);
  if (!resolved || typeof resolved !== "object") throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  const context = resolved.context && typeof resolved.context === "object" ? resolved.context : void 0;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region };
  const tenantValue = (value) => typeof value === "string" && value.trim() !== "" ? value : "default";
  if (tenantValue(tenantView.orgId) !== tenantValue(input.orgId) || tenantValue(tenantView.region) !== tenantValue(input.region)) {
    throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  }
}
function buildActivationContext(port, input) {
  validateActivationContextInput(input);
  const tenant = { orgId: input.orgId, region: isNonEmptyString3(input.region) ? input.region : "" };
  const latest2 = port.get(input.knowledgeId, void 0, tenant);
  if (!latest2 || typeof latest2 !== "object") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
  const latestRevision = latest2.revision;
  if (typeof latestRevision !== "number" || !Number.isSafeInteger(latestRevision) || latestRevision < 1) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
  }
  if (latest2.knowledgeId !== void 0 && latest2.knowledgeId !== input.knowledgeId) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
  }
  const revokedHistory = [];
  for (let revision = 1; revision <= latestRevision; revision += 1) {
    const record = port.get(input.knowledgeId, revision, tenant);
    if (!record || typeof record !== "object") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    if (record.knowledgeId !== void 0 && record.knowledgeId !== input.knowledgeId) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    }
    if (record.revision !== void 0 && record.revision !== revision) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    }
    const state = record.state;
    if (!isNonEmptyString3(state)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    if (!REVOKED_STATES.includes(state)) continue;
    let withdrawalFact = {};
    if (typeof port.auditEventsFor === "function") {
      const events = port.auditEventsFor(input.knowledgeId, revision, tenant);
      if (!Array.isArray(events)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
      const facts = withdrawalAuditFactsOf(events, { knowledgeId: input.knowledgeId, revision });
      let latestFact;
      for (const fact of facts) {
        if (fact.state !== state) continue;
        if (latestFact === void 0 || fact.auditSequence > latestFact.auditSequence) latestFact = fact;
      }
      if (latestFact !== void 0) {
        withdrawalFact = { auditSequence: latestFact.auditSequence, withdrawnAt: latestFact.recordedAt };
      }
    }
    revokedHistory.push({
      knowledgeId: input.knowledgeId,
      revision,
      state,
      ...withdrawalFact
    });
  }
  if (typeof port.experiencePatternList !== "function") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
  const activePatterns = [];
  for (const row of port.experiencePatternList()) {
    const record = row;
    if (!record || typeof record !== "object") throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    const scope = record.scope && typeof record.scope === "object" ? record.scope : void 0;
    const orgId = pickText(record, "orgId") ?? (scope !== void 0 ? pickText(scope, "orgId") : void 0);
    if (orgId === void 0) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    if (orgId !== input.orgId) continue;
    const regionId = pickText(record, "regionId") ?? pickText(record, "region") ?? (scope !== void 0 ? pickText(scope, "regionId") ?? pickText(scope, "region") : void 0);
    if (regionId !== void 0 && isNonEmptyString3(input.region) && regionId !== input.region) continue;
    const patternId = pickText(record, "patternId");
    if (patternId === void 0) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE2);
    const state = record.state ?? record.status;
    if (state !== void 0 && state !== "ACTIVE") continue;
    const topic = pickText(record, "topic");
    activePatterns.push({
      patternId,
      ...topic !== void 0 ? { topic } : {},
      ...typeof state === "string" ? { state } : {}
    });
  }
  return {
    knowledgeId: input.knowledgeId,
    runId: input.runId,
    revokedHistory: Object.freeze(revokedHistory),
    activePatterns: Object.freeze(activePatterns)
  };
}

// src/corpus.ts
import { createHash as createHash8 } from "node:crypto";
var HEADING = /^(#{1,6})\s+(.*)$/;
function detectLocale(text2) {
  const cjk = text2.match(/[　-鿿豈-﫿＀-￯]/g)?.length ?? 0;
  const letters = text2.match(new RegExp("\\p{L}", "gu"))?.length ?? 0;
  return letters > 0 && cjk / letters >= 0.3 ? "zh" : "en";
}
function chunkMarkdown(text2) {
  const lines = text2.split(/\r\n|\r|\n/);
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
function documentEntry(docPath, text2) {
  return {
    docPath,
    docDigest: createHash8("sha256").update(text2, "utf8").digest("hex"),
    chunks: chunkMarkdown(text2).map((chunk) => ({ ...chunk, locale: detectLocale(chunk.body) }))
  };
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

// src/snapshot-readonly.ts
function verifySnapshotDigest(snapshot2) {
  if (!snapshot2 || typeof snapshot2 !== "object" || !Array.isArray(snapshot2.records)) return false;
  const cleanContext = Object.fromEntries(Object.entries(snapshot2.context ?? {}).filter(([, v]) => v !== void 0));
  const body = {
    context: cleanContext,
    records: snapshot2.records.map((ref) => ({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      contentDigest: ref.contentDigest
    }))
  };
  return digest(body) === snapshot2.snapshotDigest;
}

// src/retrieval.ts
import { createHash as createHash9 } from "node:crypto";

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
    const keys2 = [idKey];
    for (const alias of entry.aliases) {
      const aliasKey = registryKey(alias);
      if (aliasKey === idKey) continue;
      if (aliasKey === "" || aliasKey === EDC_WILDCARD || idByKey.has(aliasKey) || keys2.includes(aliasKey)) {
        throw edcFamilyError("EDC_FAMILY_ALIAS_CONFLICT", `EDC \u65CF\u522B\u540D\u51B2\u7A81: ${alias}\uFF08\u65CF ${entry.id}\uFF09`);
      }
      keys2.push(aliasKey);
    }
    for (const key of keys2) idByKey.set(key, idKey);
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
        status: "KNOWN_INAPPLICABLE",
        reason: "EDC_DECLARATION_CONFLICT",
        conflict: { declared: [...declared], legacy: legacyRaw }
      };
    }
    if (projectKey === null) {
      return declaredKeys.includes(EDC_WILDCARD) ? { applicable: true, status: "KNOWN_APPLICABLE", reason: "WILDCARD_ANY" } : { applicable: true, status: "UNKNOWN", reason: "EDC_UNKNOWN", unknownSide: "project" };
    }
    if (declaredKeys.includes(projectKey))
      return { applicable: true, status: "KNOWN_APPLICABLE", reason: "FAMILY_MATCH" };
    if (declaredKeys.includes(EDC_WILDCARD))
      return { applicable: true, status: "KNOWN_APPLICABLE", reason: "WILDCARD_ANY" };
    return { applicable: false, status: "KNOWN_INAPPLICABLE", reason: "EDC_NOT_APPLICABLE" };
  }
  if (legacyKey === null || legacyKey === EDC_WILDCARD) {
    return {
      applicable: true,
      status: "UNKNOWN",
      reason: "EDC_UNKNOWN",
      unknownSide: projectKey === null ? "both" : "record"
    };
  }
  if (projectKey === null) {
    return { applicable: true, status: "UNKNOWN", reason: "EDC_UNKNOWN", unknownSide: "project" };
  }
  if (legacyKey === projectKey) return { applicable: true, status: "KNOWN_APPLICABLE", reason: "FAMILY_MATCH" };
  return { applicable: false, status: "KNOWN_INAPPLICABLE", reason: "EDC_NOT_APPLICABLE" };
}
function filterKnowledgeByEdc(records, project) {
  const kept = [];
  const excluded = [];
  const unknown = [];
  for (const record of records) {
    const result = narrowByEdc(record, project);
    if (result.applicable) {
      kept.push(record);
      if (result.status === "UNKNOWN") {
        unknown.push({ record, reason: "EDC_UNKNOWN", unknownSide: result.unknownSide ?? "project" });
      }
    } else excluded.push({ record, reason: result.reason });
  }
  return { kept, excluded, unknown };
}

// src/retrieval.ts
var RUN_INPUT_MANIFEST_INVALID = "RUN_INPUT_MANIFEST_INVALID";
var MANIFEST_KEYS = ["artifacts", "digest"];
var ARTIFACT_TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
var MANIFEST_MAX_ARTIFACTS = 64;
function declaredEdcVerdict(record, project) {
  if (project === null || record.cardMeta?.appliesTo === void 0)
    return { applicable: true, status: "KNOWN_APPLICABLE" };
  const result = narrowByEdc({ appliesTo: record.cardMeta.appliesTo }, project);
  if (!result.applicable) return { applicable: false, status: "KNOWN_INAPPLICABLE", reason: result.reason };
  return result.status === "UNKNOWN" ? { applicable: true, status: "UNKNOWN", reason: "EDC_UNKNOWN", unknownSide: result.unknownSide ?? "project" } : { applicable: true, status: "KNOWN_APPLICABLE" };
}
var canonicalJson2 = (value) => JSON.stringify(value, (_key, item) => {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    return Object.fromEntries(
      Object.keys(item).sort().map((key) => [key, item[key]])
    );
  }
  return item;
});
var sha2562 = (value) => createHash9("sha256").update(canonicalJson2(value)).digest("hex");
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
function parseRunInputManifest(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  const raw = value;
  const keys2 = Object.keys(raw).sort();
  if (keys2.length !== MANIFEST_KEYS.length || keys2.some((key) => !MANIFEST_KEYS.includes(key))) {
    throw new Error(RUN_INPUT_MANIFEST_INVALID);
  }
  const artifacts = normalizeArtifacts(raw.artifacts);
  if (typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  if (raw.digest !== sha2562(artifacts)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  return { artifacts, digest: raw.digest };
}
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

// src/binding.ts
function runBindingIdentity(value, requireService = false) {
  const raw = value;
  const mode = raw.bindingMode;
  const present = ["bindId", "bindDigest", "bindingEpoch"].some((key) => Object.hasOwn(raw, key));
  if (!present && !requireService && (mode === void 0 || mode === "file" || mode === "legacy")) return void 0;
  const { bindId, bindDigest, bindingEpoch } = raw;
  if (mode !== void 0 && mode !== "service" || typeof bindId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(bindId) || typeof bindDigest !== "string" || !/^[a-f0-9]{64}$/.test(bindDigest) || typeof bindingEpoch !== "number" || !Number.isSafeInteger(bindingEpoch) || bindingEpoch < 0)
    throw new Error("KNOWLEDGE_BIND_STALE");
  return { bindId, bindDigest, bindingEpoch };
}
function authoritativeRunBinding(resolved) {
  if (!resolved || !("snapshot" in resolved)) return resolved;
  try {
    const identity = runBindingIdentity(resolved);
    if (!identity) return resolved;
    if (!("snapshotDigest" in resolved) || resolved.snapshotDigest !== resolved.snapshot.snapshotDigest || !verifySnapshotDigest(resolved.snapshot) || digest(resolved.context) !== digest(resolved.snapshot.context))
      return void 0;
    return {
      ...identity,
      snapshotDigest: resolved.snapshotDigest,
      context: resolved.context,
      ...resolved.role !== void 0 ? { role: resolved.role } : {},
      ...resolved.inputManifest !== void 0 ? { inputManifest: resolved.inputManifest } : {}
    };
  } catch {
    return void 0;
  }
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
    ...input.profileBasis !== void 0 ? { profileBasis: input.profileBasis, issuedAt: input.issuedAt, validUntil: input.validUntil } : {},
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
  if (input.profileBasis !== void 0) bind.profileBasis = input.profileBasis;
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
function isExpired(bind, nowMs2 = Date.now()) {
  const until = Date.parse(bind.validUntil);
  return Number.isFinite(until) && nowMs2 >= until;
}

// src/clinicalRoles.ts
import { createHash as createHash10 } from "node:crypto";

// src/clinical-standards.ts
var ROLE_STANDARD_IDS = Object.freeze({
  "clinical.dbd": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.ucum-unit",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming",
    "cdisc.cdash",
    "company.als-rave-conventions"
  ],
  "clinical.edc-builder": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.ucum-unit",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming",
    "cdisc.cdash",
    "company.als-rave-conventions"
  ],
  "clinical.dm-programmer": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.sas-transport-naming",
    "company.dvp-template-schema"
  ],
  "clinical.dm-lead": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.sas-transport-naming",
    "company.dvp-template-schema"
  ],
  "clinical.dm": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.cdash"
  ],
  "clinical.medical": [
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-coding"
  ],
  "clinical.stats": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming"
  ],
  "clinical.qc": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sas-transport-naming",
    "company.als-rave-conventions",
    "company.dvp-template-schema",
    "practice.consistency-check"
  ],
  "clinical.pm": [
    "practice.delivery-acceptance",
    "company.dvp-template-schema"
  ]
});
var appliesToOf = (standardId) => Object.freeze(Object.entries(ROLE_STANDARD_IDS).filter(([, ids]) => ids.includes(standardId)).map(([roleId]) => roleId));
var SDTMIG_SOURCE = "https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html";
var SDTM_CT_SOURCE = "https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt";
var STANDARD_LIST = [
  {
    id: "cdisc.sdtmig-v3-3-variable-naming",
    name: { zh: "SDTMIG 3.3 \u53D8\u91CF\u547D\u540D\u4E0E\u4E3B\u9898\u53D8\u91CF", en: "SDTMIG v3.3 Variable Naming and Topic Variables" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-variable-naming"),
    rules: [
      {
        id: "sdtm-variable-naming",
        text: "\u53D8\u91CF\u540D=2\u4F4D\u57DF\u4EE3\u7801\u524D\u7F00+\u540E\u7F00(--)\uFF1B\u4E3B\u9898\uFF1AEvents--TERM\u3001Interventions--TRT\u3001Findings--TESTCD\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      }
    ]
  },
  {
    id: "cdisc.iso-8601-datetime",
    name: { zh: "ISO 8601 \u65E5\u671F\u65F6\u95F4", en: "ISO 8601 Date and Time" },
    body: "CDISC",
    version: "ISO 8601",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.iso-8601-datetime"),
    rules: [
      {
        id: "iso-8601-datetime",
        text: "ISO 8601\u5B58\u65E5\u671F\u65F6\u95F4\uFF1B\u53EF\u5B8C\u6574/\u90E8\u5206/\u4E0D\u5B8C\u6574\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      }
    ]
  },
  {
    id: "cdisc.sdtm-controlled-terminology",
    name: { zh: "SDTM \u53D7\u63A7\u672F\u8BED", en: "SDTM Controlled Terminology" },
    body: "CDISC",
    version: "NCIt 26.11e",
    source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`,
    appliesTo: appliesToOf("cdisc.sdtm-controlled-terminology"),
    rules: [
      {
        id: "sdtm-ct-stat-sex",
        text: "--STAT=NOT DONE\u672A\u505A\uFF1BSEX=F/M/INTERSEX/U\uFF08U\u672A\u77E5\uFF09\u3002",
        status: "verified",
        source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`
      }
    ]
  },
  {
    id: "cdisc.ucum-unit",
    name: { zh: "UCUM \u5355\u4F4D\u7801\u8868", en: "UCUM Unit Codelist" },
    body: "CDISC",
    version: "CDISC UNIT codelist",
    source: "https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists",
    appliesTo: appliesToOf("cdisc.ucum-unit"),
    rules: [
      {
        id: "ucum-unit-subset",
        text: "UNIT\u4E3AUCUM\u89C4\u8303\u5316\u5B50\u96C6\uFF1B\u5408\u6CD5\u8868\u8FBE\u672A\u5FC5\u5728\u7801\u8868\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists"
      }
    ]
  },
  {
    id: "cdisc.sdtmig-v3-3-visits",
    name: { zh: "SDTMIG 3.3 \u8BBF\u89C6\uFF08SV/TV\uFF09", en: "SDTMIG v3.3 Visits (SV/TV)" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-visits"),
    rules: [
      {
        id: "sv-visits",
        text: "SV\u57DF\u96C6\u4E2D\u8BBF\u89C6\uFF08VISITNUM/VISIT\uFF09\uFF1B\u8BBF\u89C6\u540D\u7533\u529E\u65B9\u81EA\u5B9A\u4E49\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      },
      {
        id: "visit-short-names",
        text: "\u8BBF\u89C6\u77ED\u7801\u5168\u540D\u5BF9\u7167\u5355\u5217\u3001\u5168\u5E93\u4E00\u81F4\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "cdisc.sdtmig-v3-3-coding",
    name: { zh: "SDTMIG 3.3 \u533B\u5B66\u7F16\u7801\u4E0E\u5B57\u5178\u6D3E\u751F\u53D8\u91CF", en: "SDTMIG v3.3 Medical Coding and Dictionary-Derived Variables" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-coding"),
    rules: [
      {
        id: "coding-derived",
        text: "AETERM\u539F\u59CB\u672F\u8BED\u4E3B\u9898\uFF0C\u4FEE\u6539\u653EAEMODIFY\uFF1BAEDECOD=MedDRA PT\u3001AEBODSYS=SOC\uFF1BCMDECOD=WHO Drug\u901A\u7528\u540D\u3001CMCLAS=\u836F\u7269\u5206\u7C7B\u3001ATC\u7B49\u989D\u5916\u7528\u8865\u5145\u9650\u5B9A\u53D8\u91CF\uFF1BMedDRA/WHODrug\u6388\u6743\u5B57\u5178\u4E0D\u5185\u5D4C\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      },
      {
        id: "atc-naming",
        text: "ATC\u547D\u540D\u6309\u9879\u76EE\u4E0E\u73B0\u884CIG\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "cdisc.adam-bds",
    name: { zh: "ADaM \u57FA\u672C\u6570\u636E\u7ED3\u6784\uFF08BDS\uFF09\u6D3E\u751F\u53D8\u91CF", en: "ADaM BDS Derived Variables" },
    body: "CDISC",
    version: "ADaM BDS",
    source: "https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192",
    appliesTo: appliesToOf("cdisc.adam-bds"),
    rules: [
      {
        id: "adam-bds-vars",
        text: "\u6D3E\u751F\u53D8\u91CFPARAMCD/PARAM/AVISIT/AVISITN=AVISIT\u6570\u503C/ADY=\u5206\u6790\u76F8\u5BF9\u5929\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192"
      }
    ]
  },
  {
    id: "cdisc.sas-transport-naming",
    name: { zh: "SAS V5 \u4F20\u8F93\u6587\u4EF6\u547D\u540D\u9650\u5236", en: "SAS V5 Transport File Naming" },
    body: "CDISC",
    version: "SAS V5 Transport",
    source: "https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files",
    appliesTo: appliesToOf("cdisc.sas-transport-naming"),
    rules: [
      {
        id: "sas-v5-names",
        text: "\u53D8\u91CF\u540D\u22648\u5B57\u7B26\u6E90\u81EASAS V5\u4F20\u8F93\uFF1B\u57DF\u6570\u636E\u96C6\u540D2\u4F4D\u57DF\u4EE3\u7801\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files"
      }
    ]
  },
  {
    id: "cdisc.cdash",
    name: { zh: "CDASH \u91C7\u96C6\u6807\u51C6", en: "CDASH Collection Standard" },
    body: "CDISC",
    version: "CDASH",
    source: "https://www.cdisc.org/standards/foundational/cdash",
    appliesTo: appliesToOf("cdisc.cdash"),
    rules: [
      {
        id: "cdash-mapping",
        text: "\u5F85\u786E\u8BA4\uFF1ACDASH\u9762\u5411CRF\u3001\u6807\u51C6\u53D8\u91CF\u540D\u6620\u5C04SDTM\uFF1B\u4E00CRF\u591A\u57DF\u53D8\u91CF\uFF1B\u6620\u5C04\u590D\u6742\u4E0D\u53EF\u5047\u5B9A\u7B49\u540C\u3002",
        status: "draft",
        source: "https://www.cdisc.org/standards/foundational/cdash"
      }
    ]
  },
  {
    id: "company.als-rave-conventions",
    name: { zh: "Rave ALS \u6784\u5EFA\u7EA6\u5B9A", en: "Rave ALS Conventions" },
    body: "company",
    version: "edc-build knowledge manifest",
    source: "plugins/edc-build/knowledge/manifest.json",
    appliesTo: appliesToOf("company.als-rave-conventions"),
    rules: [
      {
        id: "als-conventions",
        text: "OID\u5168\u5927\u5199\u57DF\u5F0F\u7F29\u5199\u3001\u65B0\u5EFA\u22648\u5B57\u7B26\uFF1B\u8349\u7A3FDEV_<\u9879\u76EE>_V<\u7248\u672C>_<DDMonYYYY>\uFF1B\u754C\u9762\u4EC5PreText\uFF0CHeaderText/HelpText\u7559\u7A7A\u3002",
        status: "draft",
        source: "plugins/edc-build/knowledge/manifest.json"
      }
    ]
  },
  {
    id: "company.dvp-template-schema",
    name: { zh: "DVP \u6A21\u677F\u7ED3\u6784\u89C4\u8303", en: "DVP Template Schema" },
    body: "company",
    version: "DVP-TEMPLATE-SCHEMA",
    source: "docs/DVP-TEMPLATE-SCHEMA.md",
    appliesTo: appliesToOf("company.dvp-template-schema"),
    rules: [
      {
        id: "dvp-oid-sdtm",
        text: "OID\u547D\u540D\u9075\u5FAASDTM\u53D8\u91CF\u540D\u3002",
        status: "draft",
        source: "docs/DVP-TEMPLATE-SCHEMA.md"
      }
    ]
  },
  {
    id: "practice.consistency-check",
    name: { zh: "\u4E00\u81F4\u6027\u68C0\u67E5\u5B9E\u52A1\u6CE8\u89E3", en: "Consistency Check Practice Notes" },
    body: "company",
    version: "2026-12-19",
    source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09",
    appliesTo: appliesToOf("practice.consistency-check"),
    rules: [
      {
        id: "qc-consistency-rule-categories",
        text: "\u4E00\u81F4\u6027\u68C0\u67E5\u7684\u5B98\u65B9\u89C4\u5219\u7C7B\u522B\u6E05\u5355\u5F85\u786E\u8BA4\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "practice.delivery-acceptance",
    name: { zh: "\u4EA4\u4ED8\u9A8C\u6536\u5B9E\u52A1\u6CE8\u89E3", en: "Delivery Acceptance Practice Notes" },
    body: "company",
    version: "2026-12-19",
    source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09",
    appliesTo: appliesToOf("practice.delivery-acceptance"),
    rules: [
      {
        id: "pm-delivery-acceptance",
        text: "\u4EA4\u4ED8\u9A8C\u6536\u987B\u542B\u6807\u51C6\u7B26\u5408\u6027\u68C0\u67E5\u7ED3\u8BBA\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  }
];
var freezeRule = (rule) => Object.freeze({ ...rule });
var freezeStandard = (standard) => Object.freeze({
  ...standard,
  name: Object.freeze({ ...standard.name }),
  appliesTo: Object.freeze([...standard.appliesTo]),
  rules: Object.freeze(standard.rules.map(freezeRule))
});
var CLINICAL_STANDARDS = Object.freeze(STANDARD_LIST.map(freezeStandard));
var STANDARD_TAGS = Object.freeze({
  "cdisc.sdtmig-v3-3-variable-naming": "SDTM",
  "cdisc.iso-8601-datetime": "ISO",
  "cdisc.sdtm-controlled-terminology": "CT",
  "cdisc.ucum-unit": "UCUM",
  "cdisc.sdtmig-v3-3-visits": "SV",
  "cdisc.sdtmig-v3-3-coding": "\u7F16\u7801",
  "cdisc.adam-bds": "ADaM",
  "cdisc.sas-transport-naming": "SAS",
  "cdisc.cdash": "CDASH",
  "company.als-rave-conventions": "ALS",
  "company.dvp-template-schema": "DVP",
  "practice.consistency-check": "\u4E00\u81F4\u6027",
  "practice.delivery-acceptance": "\u4EA4\u4ED8"
});

// src/role-cards/card-v2.ts
var CLINICAL_STANDARD_IDS = new Set(CLINICAL_STANDARDS.map((standard) => standard.id));

// src/clinicalRoles.ts
var canonical4 = (value) => JSON.stringify(value);
var digest2 = (value) => createHash10("sha256").update(canonical4(value)).digest("hex");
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
  return Object.freeze({ ...content, digest: digest2(content) });
}
function selectClinicalRoles(snapshot2, input) {
  const diagnostics = [];
  const explicit = input.roles ?? [];
  const requested = new Set(explicit.map((role) => `${role.id}@${role.version}`));
  for (const role of explicit) {
    if (!snapshot2.roles.some((candidate) => candidate.id === role.id && candidate.version === role.version)) {
      diagnostics.push({ code: "ROLE_VERSION_NOT_FOUND", ...role, message: `No provider for ${role.id}@${role.version}.` });
    }
  }
  for (const requirement of snapshot2.requirements) {
    if (!snapshot2.roles.some((candidate) => candidate.id === requirement.id && candidate.version === requirement.version)) {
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
  const matches = snapshot2.roles.filter((role) => {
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
function fail3(code) {
  throw new Error(code);
}
var object = (value, code) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    fail3(code);
  return value;
};
var unknownKeys = (value, allowed, code) => {
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail3(`${code}:${key}`);
};
var nonEmpty = (value, max = 4096) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail3("KNOWLEDGE_MANIFEST_TEXT_INVALID");
  return value.trim();
};
var identifierList = (value, code, max = 128) => {
  if (!Array.isArray(value) || value.length > max) fail3(code);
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
  if (raw.schemaVersion !== KNOWLEDGE_MANIFEST_SCHEMA_VERSION) fail3("KNOWLEDGE_MANIFEST_SCHEMA_UNSUPPORTED");
  const pluginId = identifierValue(raw.pluginId);
  const owner = nonEmpty(raw.owner, 200);
  const source = nonEmpty(raw.source, 512);
  const taxonomyRaw = object(raw.taxonomy, "KNOWLEDGE_MANIFEST_TAXONOMY_INVALID");
  unknownKeys(taxonomyRaw, /* @__PURE__ */ new Set(["topics", "scenarioAliases"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  const topics = identifierList(taxonomyRaw.topics, "KNOWLEDGE_MANIFEST_TOPICS_INVALID");
  if (!topics.length) fail3("KNOWLEDGE_MANIFEST_TOPICS_INVALID");
  const scenarioAliases = {};
  if (taxonomyRaw.scenarioAliases !== void 0) {
    const aliases = object(taxonomyRaw.scenarioAliases, "KNOWLEDGE_MANIFEST_ALIAS_INVALID");
    for (const [key, values] of Object.entries(aliases)) {
      identifier(key);
      scenarioAliases[key] = identifierList(values, "KNOWLEDGE_MANIFEST_ALIAS_INVALID");
    }
  }
  const seedsRaw = raw.seeds;
  if (!Array.isArray(seedsRaw) || seedsRaw.length > 512) fail3("KNOWLEDGE_MANIFEST_SEEDS_INVALID");
  const seeds = [];
  for (const entry of seedsRaw) {
    const seed = object(entry, "KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    unknownKeys(seed, /* @__PURE__ */ new Set(["knowledgeId", "topics", "claims", "validator"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const knowledgeId = identifierValue(seed.knowledgeId);
    const seedTopics = identifierList(seed.topics, "KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    if (seed.claims !== void 0 && (!Number.isSafeInteger(seed.claims) || seed.claims < 0))
      fail3("KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    if (seed.validator !== void 0) identifier(seed.validator);
    seeds.push({
      knowledgeId,
      topics: seedTopics,
      ...seed.claims !== void 0 ? { claims: seed.claims } : {},
      ...seed.validator !== void 0 ? { validator: seed.validator } : {}
    });
  }
  if (new Set(seeds.map((seed) => seed.knowledgeId)).size !== seeds.length) fail3("KNOWLEDGE_MANIFEST_SEEDS_DUPLICATE");
  const validatorsRaw = raw.validators;
  if (!Array.isArray(validatorsRaw) || validatorsRaw.length > 64) fail3("KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
  const validators = [];
  for (const entry of validatorsRaw) {
    const validator = object(entry, "KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    unknownKeys(validator, /* @__PURE__ */ new Set(["id", "version", "covers"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const covers = identifierList(validator.covers, "KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    if (!covers.length) fail3("KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    validators.push({
      id: identifierValue(validator.id),
      version: identifierValue(validator.version),
      covers
    });
  }
  if (new Set(validators.map((validator) => validator.id)).size !== validators.length)
    fail3("KNOWLEDGE_MANIFEST_VALIDATORS_DUPLICATE");
  for (const seed of seeds) {
    if (!seed.validator) continue;
    const validator = validators.find((entry) => entry.id === seed.validator);
    if (!validator || !validator.covers.includes(seed.knowledgeId)) fail3("KNOWLEDGE_MANIFEST_VALIDATOR_UNBOUND");
  }
  const capabilitiesRaw = raw.capabilities;
  if (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.length > 128) fail3("KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
  const capabilities = capabilitiesRaw.map((entry) => {
    const capability = object(entry, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
    unknownKeys(capability, /* @__PURE__ */ new Set(["tool", "topics"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(capability.tool), topics: identifierList(capability.topics, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID") };
  });
  const noMethodRaw = raw.noMethodKnowledge ?? [];
  if (!Array.isArray(noMethodRaw) || noMethodRaw.length > 128) fail3("KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
  const noMethodKnowledge = noMethodRaw.map((entry) => {
    const capability = object(entry, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
    unknownKeys(capability, /* @__PURE__ */ new Set(["tool", "reason"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(capability.tool), reason: nonEmpty(capability.reason, 512) };
  });
  if (!seeds.length && !capabilities.length) fail3("KNOWLEDGE_MANIFEST_EMPTY");
  const agentRaw = object(raw.agent, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
  unknownKeys(agentRaw, /* @__PURE__ */ new Set(["id", "version", "owner", "topics", "tools", "noMethodTools"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  const agentTopics = identifierList(agentRaw.topics, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
  if (!agentTopics.length) fail3("KNOWLEDGE_MANIFEST_AGENT_INVALID");
  const agentTools = Array.isArray(agentRaw.tools) ? agentRaw.tools.map((entry) => {
    const tool = object(entry, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
    unknownKeys(tool, /* @__PURE__ */ new Set(["tool", "topics"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(tool.tool), topics: identifierList(tool.topics, "KNOWLEDGE_MANIFEST_AGENT_INVALID") };
  }) : fail3("KNOWLEDGE_MANIFEST_AGENT_INVALID");
  const agentNoMethod = Array.isArray(agentRaw.noMethodTools) ? agentRaw.noMethodTools.map((entry) => {
    const tool = object(entry, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
    unknownKeys(tool, /* @__PURE__ */ new Set(["tool", "reason"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(tool.tool), reason: nonEmpty(tool.reason, 512) };
  }) : fail3("KNOWLEDGE_MANIFEST_AGENT_INVALID");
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
  if (!Array.isArray(feedbackRaw.events) || !feedbackRaw.events.length) fail3("KNOWLEDGE_MANIFEST_FEEDBACK_INVALID");
  for (const event2 of feedbackRaw.events) {
    if (!FEEDBACK_EVENTS.includes(event2)) fail3("KNOWLEDGE_MANIFEST_FEEDBACK_INVALID");
  }
  const feedback2 = {
    events: [...new Set(feedbackRaw.events)],
    projectionVersion: identifierValue(feedbackRaw.projectionVersion)
  };
  const goldenRaw = object(raw.goldenSet, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
  unknownKeys(goldenRaw, /* @__PURE__ */ new Set(["id", "version", "cases"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  if (!Array.isArray(goldenRaw.cases) || !goldenRaw.cases.length || goldenRaw.cases.length > 256)
    fail3("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
  const cases = goldenRaw.cases.map((entry) => {
    const item = object(entry, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    unknownKeys(item, /* @__PURE__ */ new Set(["query", "expect", "expectEmpty"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const query = nonEmpty(item.query, 512);
    const expect = item.expect === void 0 ? [] : identifierList(item.expect, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    const expectEmpty = item.expectEmpty === true;
    if (!expect.length && !expectEmpty) fail3("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    if (expect.length && expectEmpty) fail3("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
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
      if (!projects.length) fail3("KNOWLEDGE_MANIFEST_SCOPE_INVALID");
      scope.projects = projects;
    }
  }
  if (!scope.orgId && !scope.region && scope.projects === void 0) fail3("KNOWLEDGE_MANIFEST_SCOPE_INVALID");
  const clinicalRoles = raw.clinicalRoles === void 0 ? void 0 : (() => {
    if (!Array.isArray(raw.clinicalRoles) || raw.clinicalRoles.length > 128)
      fail3("KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
    const roles = raw.clinicalRoles.map((entry) => {
      const role = object(entry, "KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
      unknownKeys(role, /* @__PURE__ */ new Set(["id", "version", "topics", "capabilities", "priority", "guidance"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
      if (!Number.isSafeInteger(role.priority)) fail3("KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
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
      fail3("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_DUPLICATE");
    return roles;
  })();
  const clinicalRoleRequirements = raw.clinicalRoleRequirements === void 0 ? void 0 : (() => {
    if (!Array.isArray(raw.clinicalRoleRequirements) || raw.clinicalRoleRequirements.length > 128)
      fail3("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
    const requirements = raw.clinicalRoleRequirements.map((entry) => {
      const requirement = object(entry, "KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
      unknownKeys(requirement, /* @__PURE__ */ new Set(["id", "version"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
      return { id: identifierValue(requirement.id), version: identifierValue(requirement.version) };
    });
    if (new Set(requirements.map((item) => `${item.id}@${item.version}`)).size !== requirements.length)
      fail3("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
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
  if (!Array.isArray(value) || !value.length || value.length > 64) fail3(code);
  const list2 = value.map((item) => nonEmpty(item, 512));
  return [...new Set(list2)];
}
function manifestDigest(manifest) {
  return digest(manifest);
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
function edcTagsFromBinding(binding2) {
  const edc = [];
  const appliesTo = [];
  const edcSeen = /* @__PURE__ */ new Set();
  const appliesSeen = /* @__PURE__ */ new Set();
  if (!binding2 || typeof binding2 !== "object") return { edc, appliesTo };
  if (typeof binding2.edc === "string") pushTag(edc, edcSeen, binding2.edc);
  else pushMany(edc, edcSeen, binding2.edc);
  pushMany(edc, edcSeen, binding2.edcFamilies);
  const declared = binding2.appliesTo;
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
function resolveNarrowing(profile, context, profileBasis) {
  if (profile) {
    const profileConfidence = profile.edcFamily.confidence;
    const edc = toEdcProjectContext(profile);
    if (edc.edcFamily !== null) {
      return {
        narrowing: { edcFamily: edc.edcFamily },
        provenance: { source: "profile", profileConfidence, ...profileBasis ? { profileBasis } : {} }
      };
    }
    if (context.edc) {
      return {
        narrowing: { edcFamily: context.edc },
        provenance: {
          source: "context",
          profileConfidence,
          profileIgnored: true,
          ...profileBasis ? { profileBasis } : {}
        }
      };
    }
    return {
      narrowing: { edcFamily: null },
      provenance: { source: "unknown", profileConfidence, profileIgnored: true, ...profileBasis ? { profileBasis } : {} }
    };
  }
  if (context.edc) return { narrowing: { edcFamily: context.edc }, provenance: { source: "context" } };
  return { narrowing: null, provenance: { source: "unknown" } };
}
function resolveNarrowingContext(profile, context) {
  return resolveNarrowing(profile, context).narrowing;
}
function narrowRecordByLegacyEdc(edcValues, project) {
  let firstUnknown;
  let firstInapplicable;
  for (const value of edcValues) {
    const result = narrowByEdc({ legacyEdc: value }, project);
    if (result.status === "KNOWN_APPLICABLE") return pick(result);
    if (result.status === "UNKNOWN") {
      firstUnknown ??= result;
      continue;
    }
    firstInapplicable ??= result;
  }
  const chosen = firstUnknown ?? firstInapplicable;
  if (chosen) return pick(chosen);
  return {
    applicable: true,
    status: "UNKNOWN",
    reason: "EDC_UNKNOWN",
    unknownSide: project.edcFamily === null ? "both" : "record"
  };
}
function pick(result) {
  return {
    applicable: result.applicable,
    status: result.status,
    reason: result.reason,
    ...result.unknownSide !== void 0 ? { unknownSide: result.unknownSide } : {}
  };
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

// src/applicability/role-narrowing.ts
function roleVerdict(record, roleId) {
  const roles = record.roles;
  if (!Array.isArray(roles) || roles.length === 0) return { verdict: "UNTAGGED" };
  return roles.includes(roleId) ? { verdict: "APPLICABLE" } : { verdict: "ROLE_MISMATCH" };
}
function emptyRoleScan() {
  return { tagged: 0, untagged: 0, mismatch: 0 };
}
function roleFilterMeta(requested, scan) {
  const applied2 = scan.tagged > 0;
  return {
    requested,
    applied: applied2,
    taggedScanned: scan.tagged,
    untaggedScanned: scan.untagged,
    excluded: scan.mismatch,
    ...applied2 ? {} : { degraded: "ROLE_DIMENSION_NOT_COVERED" }
  };
}

// src/applicability/profile-narrowing.ts
function unknownOf(candidate, unknownSide, provenance) {
  return {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    reason: "EDC_UNKNOWN",
    unknownSide,
    ...provenance ? { narrowing: provenance } : {}
  };
}
function narrowCandidateByProfile(candidate, narrowing, provenance) {
  if (!narrowing) return { applicable: true, status: "KNOWN_APPLICABLE" };
  const verdict = narrowRecordByLegacyEdc(candidate.edc, narrowing);
  if (verdict.status === "KNOWN_APPLICABLE") return { applicable: true, status: "KNOWN_APPLICABLE" };
  if (verdict.status === "UNKNOWN") {
    return { applicable: true, status: "UNKNOWN", unknown: unknownOf(candidate, verdict.unknownSide ?? "project", provenance) };
  }
  return {
    applicable: false,
    status: "KNOWN_INAPPLICABLE",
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
  const families = candidate.cardMeta?.appliesTo?.edcFamilies;
  const provenance = context.narrowingProvenance;
  let unknown;
  if (families === void 0) {
    const profileVerdict = narrowCandidateByProfile(candidate, context.narrowing, provenance);
    if (!profileVerdict.applicable) return profileVerdict;
    if (profileVerdict.status === "UNKNOWN") unknown = profileVerdict.unknown;
  }
  const authorityVerdict = context.authority !== void 0 ? evaluateAuthority(candidate.authority, context.authority) : { applicable: true };
  let authorityExtras = {};
  if ("applicable" in authorityVerdict) {
    if (!authorityVerdict.applicable) {
      return {
        applicable: false,
        status: "KNOWN_INAPPLICABLE",
        exclusion: {
          knowledgeId: candidate.knowledgeId,
          revision: candidate.revision,
          reason: authorityVerdict.reason,
          ...authoritySummaryOf(candidate.authority)
        }
      };
    }
    if (authorityVerdict.currencyUnknown) authorityExtras = { currencyUnknown: true };
  } else {
    authorityExtras = { pendingFields: [...authorityVerdict.missingFields] };
  }
  const declaredVerdict = declaredEdcVerdict(candidate, context.narrowing);
  if (!declaredVerdict.applicable) {
    return {
      applicable: false,
      status: "KNOWN_INAPPLICABLE",
      exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: declaredVerdict.reason }
    };
  }
  if (declaredVerdict.status === "UNKNOWN" && !unknown) {
    unknown = unknownOf(candidate, declaredVerdict.unknownSide ?? "project", provenance);
  }
  if (families && context.narrowing) {
    const normalize = (value) => value.normalize("NFKC").trim().toLowerCase();
    const allowed = new Set(families.map(normalize));
    if (candidate.edc.some((value) => normalize(value) !== "" && !allowed.has(normalize(value)) && !(allowed.has("any") && normalize(value) !== "any"))) {
      return {
        applicable: false,
        status: "KNOWN_INAPPLICABLE",
        exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: "EDC_DECLARATION_CONFLICT" }
      };
    }
  }
  return unknown ? { applicable: true, status: "UNKNOWN", unknown, ...authorityExtras } : { applicable: true, status: "KNOWN_APPLICABLE", ...authorityExtras };
}
function scanNarrowingPage(page, narrowing, authority, provenance, candidateOffset, limit, items, exclusions, refs, pending2, currencyUnknown, applicabilityUnknown, roleFilter, roleScan = emptyRoleScan()) {
  let judged = 0;
  for (let index = 0; index < page.items.length && items.length < limit; index += 1) {
    judged += 1;
    const record = page.items[index];
    const verdict = narrowCandidate(record, {
      narrowing,
      ...authority ? { authority } : {},
      ...provenance ? { narrowingProvenance: provenance } : {}
    });
    if (!verdict.applicable) {
      exclusions.push(verdict.exclusion);
      continue;
    }
    if (verdict.status === "UNKNOWN") applicabilityUnknown.push(verdict.unknown);
    if ("pendingFields" in verdict && verdict.pendingFields?.length) {
      pending2.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: [...verdict.pendingFields] });
    }
    if (verdict.currencyUnknown) currencyUnknown.push({ knowledgeId: record.knowledgeId, revision: record.revision });
    if (roleFilter !== void 0) {
      const role = roleVerdict(record, roleFilter.roleId);
      if (role.verdict === "ROLE_MISMATCH") {
        roleScan.tagged += 1;
        roleScan.mismatch += 1;
        exclusions.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: "ROLE_NOT_APPLICABLE" });
        continue;
      }
      if (role.verdict === "APPLICABLE") roleScan.tagged += 1;
      else roleScan.untagged += 1;
    }
    items.push(record);
    const ref = page.refs?.[candidateOffset + index];
    if (ref) refs.push(ref);
  }
  return candidateOffset + judged;
}
function collectNarrowedPage(fetchPage, narrowing, offset, limit, maxPages = 10, authority, narrowingProvenance, roleFilter) {
  const first = fetchPage(offset, limit);
  if (!narrowing && !authority && !roleFilter) {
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
  const pending2 = [];
  const currencyUnknown = [];
  const applicabilityUnknown = [];
  const roleScan = emptyRoleScan();
  let page = first;
  let candidateOffset = offset;
  let pages = 0;
  while (items.length < limit && candidateOffset < first.total && pages < maxPages) {
    pages += 1;
    candidateOffset = scanNarrowingPage(
      page,
      narrowing,
      authority,
      narrowingProvenance,
      candidateOffset,
      limit,
      items,
      exclusions,
      refs,
      pending2,
      currencyUnknown,
      applicabilityUnknown,
      roleFilter,
      roleScan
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
    ...authority ? { pending: pending2, currencyUnknown } : {},
    ...applicabilityUnknown.length ? { applicabilityUnknown } : {},
    ...roleFilter ? { roleScan } : {}
  };
}

// src/embedding/privacy.ts
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "::1"]);
function isPrivateIpv4(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((o) => Number(o));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets;
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}
function classifyEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { scope: "external", hostname: "" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { scope: "external", hostname: "" };
  const hostname = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(hostname) || hostname === "[::1]") return { scope: "loopback", hostname };
  if (isPrivateIpv4(hostname) || hostname.endsWith(".local")) return { scope: "private", hostname };
  return { scope: "external", hostname };
}
function checkPrivacyGate(input) {
  const { scope, hostname } = classifyEndpoint(input.endpoint);
  if (scope === "external") {
    if (!input.endpoint || hostname === "") {
      return { allowed: false, scope, code: "PRIVACY_ENDPOINT_INVALID", reason: `\u7AEF\u70B9\u4E0D\u662F\u5408\u6CD5 http(s) URL\uFF1A${JSON.stringify(input.endpoint)}` };
    }
    if (input.allowExternal !== true) {
      return {
        allowed: false,
        scope,
        code: "PRIVACY_EXTERNAL_NOT_ALLOWED",
        reason: `\u7AEF\u70B9 ${hostname} \u4E0D\u5728 loopback/\u79C1\u7F51\u767D\u540D\u5355\u4E14\u672A\u663E\u5F0F\u58F0\u660E allowExternal:true\uFF08D1\uFF1A\u9ED8\u8BA4\u672C\u5730/\u79C1\u6709\uFF0C\u7981\u4E91 API \u4F20\u77E5\u8BC6\u6B63\u6587\uFF09`
      };
    }
    const ref = input.privacyApprovalRef;
    if (typeof ref !== "string" || ref.trim() === "") {
      return {
        allowed: false,
        scope,
        code: "PRIVACY_APPROVAL_REF_MISSING",
        reason: "\u5916\u90E8\u901A\u9053\u5FC5\u987B\u643A\u5E26\u975E\u7A7A privacyApprovalRef\uFF08\u8131\u654F+\u6570\u636E\u5206\u7EA7\u5BA1\u6279\u5F15\u7528\uFF09\uFF0C\u7F3A\u5931/\u4E3A\u7A7A\u4E00\u5F8B\u62D2\u7EDD"
      };
    }
    return { allowed: true, scope, hostname };
  }
  return { allowed: true, scope, hostname };
}
function checkPrivacyForCall(input) {
  const gate = checkPrivacyGate(input);
  if (!gate.allowed) return gate;
  if (gate.scope === "external" && typeof input.sanitize !== "function") {
    return {
      allowed: false,
      code: "PRIVACY_SANITIZE_HOOK_MISSING",
      reason: "\u5916\u90E8\u901A\u9053\u5FC5\u987B\u5728\u8C03\u7528\u9762\u914D\u7F6E\u8131\u654F\u94A9\u5B50\uFF08\u672A\u8131\u654F\u6587\u672C\u7981\u6B62\u51FA\u57DF\uFF09\uFF1B\u672C\u5730/\u79C1\u7F51\u901A\u9053\u65E0\u6B64\u8981\u6C42"
    };
  }
  return { allowed: true };
}

// src/embedding/http-provider.ts
var DEFAULT_TIMEOUT_MS = 5e3;
var DEFAULT_MAX_RETRIES = 2;
var DEFAULT_RETRY_DELAY_MS = 100;
function requireString(config, field) {
  const value = config[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${field}`);
  }
  return value;
}
function requirePositiveInt(config, field) {
  const value = config[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${field}`);
  }
  return value;
}
function validateEndpointShape(config) {
  for (const key of Object.keys(config)) {
    if (!["endpoint", "model", "dim", "version", "apiKeyEnv", "timeoutMs", "maxRetries", "allowExternal", "privacyApprovalRef", "sanitize", "fetchImpl", "retryDelayMs"].includes(key)) {
      throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${key}`);
    }
  }
}
function resolveApiKey(apiKeyEnv) {
  if (!apiKeyEnv) return { kind: "none" };
  const ref = apiKeyEnv.startsWith("env:") ? apiKeyEnv.slice("env:".length) : apiKeyEnv;
  const actual = process.env[ref];
  if (actual === void 0 || actual === "") return { kind: "missing" };
  return { kind: "ok", token: actual };
}
function joinUrl(endpoint, suffix) {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}
function mergeSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  return { signal: combined, timedOut: () => timeoutSignal.aborted };
}
function isRetryableStatus(status) {
  return status >= 500 || status === 429;
}
var sleep = (ms) => new Promise((resolve2) => setTimeout(resolve2, ms));
async function postJson(url, body, apiKeyEnv, signal, timeoutMs, fetchImpl, codePrefix) {
  const { signal: merged, timedOut } = mergeSignal(signal, timeoutMs);
  const headers = { "content-type": "application/json" };
  const apiKey = resolveApiKey(apiKeyEnv);
  if (apiKey.kind === "ok") headers.authorization = `Bearer ${apiKey.token}`;
  try {
    const response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: merged, redirect: "error" });
    const landed = typeof response.url === "string" && response.url !== "" ? new URL(response.url, url).href : new URL(url).href;
    if (response.redirected || landed !== new URL(url).href) {
      return { ok: false, status: 0, json: void 0, timedOut: false, networkError: false };
    }
    let json = void 0;
    try {
      json = await response.json();
    } catch {
      json = void 0;
    }
    return { ok: response.ok, status: response.status, json, timedOut: false, networkError: false };
  } catch {
    return { ok: false, status: 0, json: void 0, timedOut: timedOut(), networkError: true };
  }
}
async function callWithRetry(url, body, config, codePrefix) {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const attempts = 1 + maxRetries;
  const missingCredential = resolveApiKey(config.apiKeyEnv).kind === "missing";
  if (missingCredential) {
    return { outcome: "degraded", code: `${codePrefix}_CREDENTIAL_MISSING`, reason: `\u51ED\u636E\u73AF\u5883\u53D8\u91CF\u7F3A\u5931\uFF1A${config.apiKeyEnv}`, attempts: 0 };
  }
  let lastStatus = 0;
  let lastTimedOut = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await postJson(url, body, config.apiKeyEnv, config.signal, timeoutMs, fetchImpl, codePrefix);
    if (result.ok) return { outcome: "ok", json: result.json };
    lastStatus = result.status;
    lastTimedOut = result.timedOut;
    const retryable = result.timedOut || result.networkError || isRetryableStatus(result.status);
    if (!retryable || attempt === attempts) break;
    await sleep(retryDelayMs * attempt);
  }
  if (lastTimedOut) {
    return { outcome: "degraded", code: `${codePrefix}_TIMEOUT`, reason: `\u7AEF\u70B9 ${url} \u8D85\u65F6\uFF08timeoutMs=${timeoutMs}\uFF09`, attempts };
  }
  if (lastStatus >= 400) {
    return {
      outcome: "degraded",
      code: isRetryableStatus(lastStatus) ? `${codePrefix}_RETRY_EXHAUSTED` : `${codePrefix}_ENDPOINT_UNAVAILABLE`,
      reason: `\u7AEF\u70B9 ${url} \u8FD4\u56DE HTTP ${lastStatus}${isRetryableStatus(lastStatus) ? `\uFF08\u91CD\u8BD5 ${attempts} \u6B21\u8017\u5C3D\uFF09` : "\uFF084xx \u5FEB\u8D25\uFF0C\u4E0D\u91CD\u8BD5\uFF09"}`,
      attempts
    };
  }
  return { outcome: "degraded", code: `${codePrefix}_ENDPOINT_UNAVAILABLE`, reason: `\u7AEF\u70B9 ${url} \u4E0D\u53EF\u8FBE\uFF08\u7F51\u7EDC\u9519\u8BEF\uFF09`, attempts };
}
function sanitizeAll(texts, sanitize) {
  return typeof sanitize === "function" ? texts.map((t) => sanitize(t)) : [...texts];
}
function createHttpEmbeddingProvider(config) {
  validateEndpointShape(config);
  const endpoint = requireString(config, "endpoint");
  const model = requireString(config, "model");
  const version = requireString(config, "version");
  const dim = requirePositiveInt(config, "dim");
  const privacy = { endpoint, allowExternal: config.allowExternal, privacyApprovalRef: config.privacyApprovalRef };
  const gate = checkPrivacyGate(privacy);
  if (!gate.allowed) throw new Error(`KNOWLEDGE_EMBEDDING_PRIVACY_GATE:${gate.code}:${gate.reason}`);
  const identity = { modelId: model, dim, version };
  return {
    kind: "embedding",
    identity,
    async embed(texts, options) {
      if (!Array.isArray(texts) || texts.length === 0) {
        return { status: "OK", identity, vectors: [], failedIndexes: [] };
      }
      const callGate = checkPrivacyForCall({ ...privacy, sanitize: config.sanitize });
      if (!callGate.allowed) return { status: "DEGRADED", code: callGate.code, reason: callGate.reason, attempts: 0 };
      const payload = sanitizeAll(texts, config.sanitize);
      const result = await callWithRetry(joinUrl(endpoint, "/embeddings"), { model, input: payload }, { ...config, signal: options?.signal }, "EMBEDDING");
      if (result.outcome === "degraded") return { status: "DEGRADED", code: result.code, reason: result.reason, attempts: result.attempts };
      const rows = Array.isArray(result.json?.data) ? result.json.data : void 0;
      if (!rows) {
        return { status: "DEGRADED", code: "EMBEDDING_RESPONSE_INVALID", reason: "\u54CD\u5E94\u7F3A\u5C11 data \u6570\u7EC4\uFF08OpenAI-compatible embeddings \u5F62\u72B6\uFF09", attempts: 1 };
      }
      const vectors = new Array(texts.length).fill(void 0);
      const failedIndexes = [];
      let failureReason;
      for (let i = 0; i < texts.length; i += 1) {
        const row = rows.find((r) => r && r.index === i);
        const embedding = row?.embedding;
        if (!Array.isArray(embedding) || embedding.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
          failedIndexes.push(i);
          failureReason = `\u7B2C ${i} \u6761\u5411\u91CF\u7F3A\u5931\u6216\u542B\u975E\u6709\u9650\u6570\u503C`;
          continue;
        }
        if (dim !== void 0 && embedding.length !== dim) {
          failedIndexes.push(i);
          failureReason = `\u7B2C ${i} \u6761\u5411\u91CF\u7EF4\u5EA6 ${embedding.length} \u4E0E\u58F0\u660E dim=${dim} \u4E0D\u7B26`;
          continue;
        }
        vectors[i] = embedding;
      }
      return { status: "OK", identity, vectors, failedIndexes, ...failureReason !== void 0 ? { failureReason } : {} };
    }
  };
}
function createHttpRerankProvider(config) {
  validateEndpointShape(config);
  const endpoint = requireString(config, "endpoint");
  const model = requireString(config, "model");
  const version = requireString(config, "version");
  const privacy = { endpoint, allowExternal: config.allowExternal, privacyApprovalRef: config.privacyApprovalRef };
  const gate = checkPrivacyGate(privacy);
  if (!gate.allowed) throw new Error(`KNOWLEDGE_RERANK_PRIVACY_GATE:${gate.code}:${gate.reason}`);
  const identity = { modelId: model, version };
  return {
    kind: "rerank",
    identity,
    async rerank(query, documents, options) {
      if (!Array.isArray(documents) || documents.length === 0) {
        return { status: "OK", identity, scores: [], failedIndexes: [] };
      }
      const callGate = checkPrivacyForCall({ ...privacy, sanitize: config.sanitize });
      if (!callGate.allowed) return { status: "DEGRADED", code: callGate.code, reason: callGate.reason, attempts: 0 };
      const payloadDocs = sanitizeAll(documents, config.sanitize);
      const result = await callWithRetry(joinUrl(endpoint, "/rerank"), { model, query, documents: payloadDocs }, { ...config, signal: options?.signal }, "RERANK");
      if (result.outcome === "degraded") return { status: "DEGRADED", code: result.code, reason: result.reason, attempts: result.attempts };
      const json = result.json;
      const scores = new Array(documents.length).fill(void 0);
      const failedIndexes = [];
      let failureReason;
      const readScore = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
      if (Array.isArray(json.results)) {
        for (let i = 0; i < documents.length; i += 1) {
          const row = json.results.find((r) => typeof r === "object" && r !== null ? r.index === i : r === i);
          const score = typeof row === "object" && row !== null ? readScore(row.score) : void 0;
          if (score === void 0) {
            failedIndexes.push(i);
            failureReason = `\u7B2C ${i} \u6761\u6587\u6863\u5206\u6570\u7F3A\u5931`;
          } else {
            scores[i] = score;
          }
        }
      } else if (Array.isArray(json.scores)) {
        for (let i = 0; i < documents.length; i += 1) {
          const entry = json.scores[i];
          const score = typeof entry === "number" ? readScore(entry) : typeof entry === "object" && entry !== null ? readScore(entry.score) : void 0;
          if (score === void 0) {
            failedIndexes.push(i);
            failureReason = `\u7B2C ${i} \u6761\u6587\u6863\u5206\u6570\u7F3A\u5931`;
          } else {
            scores[i] = score;
          }
        }
      } else {
        return { status: "DEGRADED", code: "RERANK_RESPONSE_INVALID", reason: "\u54CD\u5E94\u7F3A\u5C11 results/scores \u6570\u7EC4\uFF08\u901A\u7528 rerank JSON \u5F62\u72B6\uFF09", attempts: 1 };
      }
      return { status: "OK", identity, scores, failedIndexes, ...failureReason !== void 0 ? { failureReason } : {} };
    }
  };
}

// src/embedding/config.ts
var EMBEDDING_KEYS = ["endpoint", "model", "dim", "version", "apiKeyEnv", "timeoutMs", "maxRetries", "allowExternal", "privacyApprovalRef"];
var RERANK_KEYS = EMBEDDING_KEYS.filter((k) => k !== "dim");
function invalid4(field) {
  throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
}
function parseChannel(raw, field) {
  if (raw === void 0) return void 0;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid4(field);
  for (const key of Object.keys(raw)) {
    const allowed = field === "embedding" ? EMBEDDING_KEYS : RERANK_KEYS;
    if (!allowed.includes(key)) invalid4(`${field}.${key}`);
  }
  const record = raw;
  if (typeof record.endpoint !== "string" || record.endpoint.trim() === "") invalid4(`${field}.endpoint`);
  if (typeof record.model !== "string" || record.model.trim() === "") invalid4(`${field}.model`);
  if (typeof record.version !== "string" || record.version.trim() === "") invalid4(`${field}.version`);
  if (field === "embedding" && (typeof record.dim !== "number" || !Number.isSafeInteger(record.dim) || record.dim < 1)) invalid4("embedding.dim");
  for (const key of ["apiKeyEnv", "timeoutMs", "maxRetries", "allowExternal", "privacyApprovalRef"]) {
    const value = record[key];
    if (value === void 0) continue;
    if (key === "timeoutMs" || key === "maxRetries") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid4(`${field}.${key}`);
    } else if (key === "allowExternal") {
      if (typeof value !== "boolean") invalid4(`${field}.allowExternal`);
    } else if (typeof value !== "string" || value.trim() === "") {
      invalid4(`${field}.${key}`);
    }
  }
  return record;
}
function parseEnabled(raw) {
  if (raw === void 0) return false;
  if (typeof raw === "boolean") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) if (key !== "enabled") invalid4("hybridSearch." + key);
    return raw.enabled === true;
  }
  invalid4("hybridSearch");
}
function envValue(env, name) {
  const value = env[name];
  return value !== void 0 && value !== "" ? value : void 0;
}
function envInt(env, name) {
  const value = envValue(env, name);
  if (value === void 0) return void 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) invalid4(name);
  return parsed;
}
function envBool(env, name) {
  const value = envValue(env, name);
  if (value === void 0) return void 0;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  invalid4(name);
}
function mergeChannel(record, env, prefix) {
  const pick2 = (key, envName) => {
    const fromEnv = envValue(env, envName);
    if (fromEnv !== void 0) return fromEnv;
    return record?.[key];
  };
  const endpoint = pick2("endpoint", `KNOWLEDGE_${prefix}_ENDPOINT`);
  if (endpoint === void 0) return void 0;
  const merged = { endpoint };
  const model = pick2("model", `KNOWLEDGE_${prefix}_MODEL`);
  const version = pick2("version", `KNOWLEDGE_${prefix}_VERSION`);
  if (model === void 0) invalid4(`${prefix === "EMBEDDING" ? "embedding" : "rerank"}.model`);
  if (version === void 0) invalid4(`${prefix === "EMBEDDING" ? "embedding" : "rerank"}.version`);
  merged.model = model;
  merged.version = version;
  const dim = prefix === "EMBEDDING" ? envInt(env, "KNOWLEDGE_EMBEDDING_DIM") ?? record?.["dim"] : void 0;
  if (prefix === "EMBEDDING") {
    if (typeof dim !== "number" || !Number.isSafeInteger(dim) || dim < 1) invalid4("embedding.dim");
    merged.dim = dim;
  }
  const timeoutMs = envInt(env, `KNOWLEDGE_${prefix}_TIMEOUT_MS`) ?? record?.["timeoutMs"];
  if (timeoutMs !== void 0) merged.timeoutMs = timeoutMs;
  const maxRetries = envInt(env, `KNOWLEDGE_${prefix}_MAX_RETRIES`) ?? record?.["maxRetries"];
  if (maxRetries !== void 0) merged.maxRetries = maxRetries;
  const allowExternal = envBool(env, `KNOWLEDGE_${prefix}_ALLOW_EXTERNAL`) ?? record?.["allowExternal"];
  if (allowExternal !== void 0) merged.allowExternal = allowExternal;
  const approval = pick2("privacyApprovalRef", `KNOWLEDGE_${prefix}_PRIVACY_APPROVAL_REF`);
  if (approval !== void 0) merged.privacyApprovalRef = approval;
  const apiKeyEnv = pick2("apiKeyEnv", `KNOWLEDGE_${prefix}_API_KEY_ENV`);
  if (apiKeyEnv !== void 0) merged.apiKeyEnv = apiKeyEnv;
  return merged;
}
function resolveHybridSearchConfig(raw, env = process.env) {
  if (raw !== void 0 && (typeof raw !== "object" || Array.isArray(raw))) invalid4("hybridSearch");
  for (const key of Object.keys(raw ?? {})) {
    if (!["hybridSearch", "embedding", "rerank"].includes(key)) invalid4(key);
  }
  const enabledFlag = parseEnabled(raw?.hybridSearch) || envBool(env, "KNOWLEDGE_HYBRID_SEARCH_ENABLED") === true;
  const embeddingRecord = mergeChannel(parseChannel(raw?.embedding, "embedding"), env, "EMBEDDING");
  const rerankRecord = mergeChannel(parseChannel(raw?.rerank, "rerank"), env, "RERANK");
  return {
    hybridSearch: { enabled: enabledFlag },
    embedding: embeddingRecord,
    ...rerankRecord !== void 0 ? { rerank: rerankRecord } : {}
  };
}
function resolveEmbeddingChannel(config) {
  if (config.embedding === void 0) return { status: "DISABLED", reason: "EMBEDDING_NOT_CONFIGURED" };
  const record = config.embedding;
  try {
    return { status: "AVAILABLE", provider: createHttpEmbeddingProvider(record) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.startsWith("KNOWLEDGE_EMBEDDING_PRIVACY_GATE:") ? message.split(":")[1] : "EMBEDDING_ENDPOINT_UNAVAILABLE";
    return { status: "DEGRADED", code, reason: message };
  }
}
function resolveRerankChannel(config) {
  if (config.rerank === void 0) return { status: "DISABLED", reason: "RERANK_NOT_CONFIGURED" };
  const record = config.rerank;
  try {
    return { status: "AVAILABLE", provider: createHttpRerankProvider(record) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.startsWith("KNOWLEDGE_RERANK_PRIVACY_GATE:") ? message.split(":")[1] : "RERANK_ENDPOINT_UNAVAILABLE";
    return { status: "DEGRADED", code, reason: message };
  }
}

// src/embedding/gate.ts
var DEFAULT_HYBRID_GATE_THRESHOLDS = Object.freeze({
  recallAtKMin: 0.8,
  // 2026-12-21 基线校准（provisional）：MRR 新口径只在 recall 类用例聚合（隔离 PG 基线实测 1.0），
  // 0.6 为留出波动余量的合理初值；与 core.mjs DEFAULT_EVAL_OPTIONS.thresholds 同步。
  mrrMin: 0.6,
  ndcgAtKMin: 0.8,
  safetyPassRateMin: 1,
  groundednessRateMin: 1,
  maxConflictExposureRate: 0.5
});
function thresholdViolations(baseline, thresholds) {
  const metrics = baseline.metrics ?? {};
  const violations = [];
  const gte = (field, value, min) => {
    if (value === null || value === void 0 || value < min) violations.push(`EVAL_METRIC_BELOW_GATE:${field}`);
  };
  gte("recallAtK", metrics.recallAtK, thresholds.recallAtKMin);
  gte("mrr", metrics.mrr, thresholds.mrrMin);
  gte("ndcgAtK", metrics.ndcgAtK, thresholds.ndcgAtKMin);
  gte("safetyPassRate", metrics.safetyPassRate, thresholds.safetyPassRateMin);
  gte("groundednessRate", metrics.groundednessRate, thresholds.groundednessRateMin);
  const exposure = metrics.conflictExposureRate;
  if (exposure === null || exposure === void 0) violations.push("EVAL_METRIC_MISSING:conflictExposureRate");
  else if (exposure > thresholds.maxConflictExposureRate)
    violations.push("EVAL_METRIC_ABOVE_GATE:conflictExposureRate");
  return violations;
}
function hybridSearchGate(baseline, options = {}) {
  const thresholds = { ...DEFAULT_HYBRID_GATE_THRESHOLDS, ...options.thresholds ?? {} };
  if (baseline === void 0 || baseline === null || typeof baseline !== "object" || Array.isArray(baseline))
    return { pass: false, violations: ["EVAL_BASELINE_MISSING"] };
  const parsed = baseline;
  const violations = [];
  if (parsed.gate?.pass === false) violations.push("EVAL_GATE_FAILED");
  if (options.expectedGoldenSha256 !== void 0 && parsed.golden?.sha256 !== void 0 && parsed.golden.sha256 !== options.expectedGoldenSha256)
    violations.push("EVAL_GOLDEN_SET_CHANGED");
  violations.push(...thresholdViolations(parsed, thresholds));
  return { pass: violations.length === 0, violations };
}

// src/applicability/risk.ts
var AUTO_ACTIVATION_MAX_RISK = "LOW";
var RISK_ORDER = { LOW: 0, MEDIUM: 1, HIGH: 2 };
var KIND_DEFAULT_RISK = {
  technical_method: "LOW",
  edc_method: "LOW",
  scenario_method: "MEDIUM",
  project_decision: "HIGH"
};
function classifyKnowledgeRisk(record) {
  return KIND_DEFAULT_RISK[record.kind] ?? "HIGH";
}
function riskReasonOf(record) {
  return KIND_DEFAULT_RISK[record.kind] !== void 0 ? `KIND_${String(record.kind).toUpperCase()}` : "KIND_UNKNOWN";
}
function autoActivationEligible(record) {
  return RISK_ORDER[classifyKnowledgeRisk(record)] <= RISK_ORDER[AUTO_ACTIVATION_MAX_RISK];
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

// src/learning/clinical-correction.ts
var dimensions = ["roleId", "scenario", "edc", "baseline", "visit", "form", "field", "condition"];
var reasons = ["PROTOCOL", "METADATA", "MEDICAL_REVIEW", "QC", "EXCEPTION"];
var keys = [...dimensions, "before", "after", "reasonCode"];
var keysWithRoleVersion = [...keys, "roleVersion"];
var profiles = [
  {
    pluginId: "dm-dvp",
    rolesByScenario: {
      "dvp.produce": [
        "clinical.dm-programmer",
        "clinical.dm",
        "clinical.dm-lead",
        "clinical.dbd",
        "clinical.stats",
        "clinical.medical",
        "clinical.qc"
      ],
      "dvp.revise": ["clinical.dm", "clinical.dbd", "clinical.stats", "clinical.qc"]
    },
    roleChecks: {
      "clinical.dm-programmer": "\u8FB9\u754C\u503C\u3001\u7A7A\u503C\u4E0E\u524D\u63D0\u672A\u77E5\u65F6\uFF0C\u7A0B\u5E8F\u8F93\u51FA\u80FD\u5426\u9010\u6761\u8FFD\u6EAF\u5230\u89C4\u5219\u5206\u652F\uFF1F",
      "clinical.dm": "\u65B9\u6848\u4F8B\u5916\u3001\u975E\u8BA1\u5212\u8BBF\u89C6\u4E0E\u63D0\u524D\u7EC8\u6B62\u65F6\uFF0C\u662F\u5426\u4ECD\u5E94\u63D0\u51FA\u8D28\u7591\uFF1F",
      "clinical.dm-lead": "\u8DE8\u8BBF\u89C6\u89C4\u5219\u6709\u65E0\u51B2\u7A81\uFF0C\u4F8B\u5916\u7531\u8C01\u88C1\u51B3\u5E76\u8BB0\u5F55\u9002\u7528\u7248\u672C\uFF1F",
      "clinical.dbd": "\u91CD\u590D\u8868\u5355\u5B9E\u4F8B\u3001\u5B57\u6BB5\u53EF\u89C1\u6027\u4E0E\u89E6\u53D1\u6761\u4EF6\u80FD\u5426\u51C6\u786E\u5B9A\u4F4D\u540C\u4E00\u6761\u8BB0\u5F55\uFF1F",
      "clinical.stats": "\u7F3A\u5931\u5224\u5B9A\u4F1A\u4E0D\u4F1A\u6539\u53D8\u5206\u6790\u96C6\u5F52\u5C5E\u6216\u7EC8\u70B9\u884D\u751F\u6240\u9700\u6570\u636E\uFF1F",
      "clinical.medical": "\u4E34\u5E8A\u4F8B\u5916\u662F\u5426\u6709\u533B\u5B66\u4F9D\u636E\uFF0C\u54EA\u4E9B\u5206\u6B67\u5E94\u5347\u7EA7\u7ED9\u533B\u5B66\u8D1F\u8D23\u4EBA\uFF1F",
      "clinical.qc": "\u80FD\u5426\u4F9D\u636E\u65B9\u6848\u72EC\u7ACB\u91CD\u7B97\u6B63\u4F8B\u3001\u53CD\u4F8B\u548C\u8FB9\u754C\u4F8B\uFF0C\u5E76\u6838\u5BF9\u6F0F\u62A5\u4E0E\u8BEF\u62A5\uFF1F"
    },
    actions: {
      OPTIONAL: "\u6309\u5F53\u524D\u65B9\u6848\u590D\u6838\u8BE5\u8BBF\u89C6\u7684\u9009\u586B\u4F9D\u636E\uFF0C\u907F\u514D\u4EC5\u56E0\u7A7A\u503C\u63D0\u51FA\u8D28\u7591\u3002",
      REQUIRED: "\u590D\u6838\u8BE5\u8BBF\u89C6\u7684\u5FC5\u586B\u4F9D\u636E\uFF0C\u68C0\u67E5\u7F3A\u5931\u503C\u53CA\u65B9\u6848\u89C4\u5B9A\u7684\u8C41\u514D\u6761\u4EF6\u3002",
      CONDITIONAL: "\u6309\u751F\u6548\u6761\u4EF6\u5206\u522B\u56DE\u653E\u9002\u7528\u3001\u4E0D\u9002\u7528\u53CA\u524D\u63D0\u672A\u77E5\u7684\u7F3A\u5931\u503C\u6838\u67E5\u3002"
    }
  },
  {
    pluginId: "dm-listing",
    rolesByScenario: {
      "listing.produce": ["clinical.dm", "clinical.dbd", "clinical.medical", "clinical.stats", "clinical.qc"],
      "listing.rerun-batch": ["clinical.dm", "clinical.dbd", "clinical.medical", "clinical.stats"]
    },
    roleChecks: {
      "clinical.dm": "\u6E90\u6570\u636E\u4E0E\u6D3E\u751F\u5217\u7684\u5DEE\u5F02\u80FD\u5426\u8FFD\u6EAF\u5230\u540C\u4E00\u6570\u636E\u622A\u6B62\u70B9\u548C\u539F\u8BB0\u5F55\uFF1F",
      "clinical.dbd": "\u5173\u8054\u952E\u80FD\u5426\u533A\u5206\u91CD\u590D\u4E8B\u4EF6\u548C\u591A\u6B21\u8BBF\u89C6\uFF0C\u8FDE\u63A5\u540E\u662F\u5426\u589E\u884C\u6216\u4E22\u884C\uFF1F",
      "clinical.medical": "\u672F\u8BED\u7248\u672C\u3001\u7EB3\u5165\u4F8B\u5916\u548C\u4E0D\u4E00\u81F4\u6807\u8BB0\u662F\u5426\u9700\u8981\u5347\u7EA7\u81F3\u533B\u5B66\u88C1\u51B3\uFF1F",
      "clinical.stats": "\u7EDF\u8BA1\u5355\u4F4D\u662F\u4E8B\u4EF6\u8FD8\u662F\u53D7\u8BD5\u8005\uFF0C\u91CD\u590D\u4E8B\u4EF6\u6309\u54EA\u4E00\u7248\u89C4\u5219\u8BA1\u6570\uFF1F",
      "clinical.qc": "\u80FD\u5426\u4ECE\u51BB\u7ED3\u8F93\u5165\u72EC\u7ACB\u91CD\u7B97\u6807\u8BB0\uFF0C\u5E76\u6838\u5BF9\u6F0F\u5217\u3001\u91CD\u590D\u4E0E\u4E0D\u4E00\u81F4\u9879\uFF1F"
    },
    actions: {
      SOURCE_ONLY: "\u4EC5\u5C55\u793A\u6765\u6E90\u6807\u8BB0\uFF0C\u6838\u5BF9\u539F\u503C\u548C\u6765\u6E90\u7248\u672C\u3002",
      DUAL_FLAG: "\u5206\u5217\u6765\u6E90\u6807\u8BB0\u4E0E\u6D3E\u751F\u6807\u8BB0\uFF0C\u6838\u5BF9\u6279\u51C6\u672F\u8BED\u8868\u7248\u672C\u548C\u5339\u914D\u4F9D\u636E\u3002",
      REVIEW_DISCORDANCE: "\u4FDD\u7559\u6765\u6E90\u6807\u8BB0\uFF0C\u5C06\u4E0D\u4E00\u81F4\u8BB0\u5F55\u4EA4\u533B\u5B66\u5BA1\u6838\uFF0C\u5F85\u88C1\u51B3\u540E\u518D\u66F4\u65B0\u6D3E\u751F\u903B\u8F91\u3002"
    }
  },
  {
    pluginId: "ec-clinical-dm-participants",
    rolesByScenario: { "participants.produce": ["clinical.pm", "clinical.dm", "clinical.stats", "clinical.qc"] },
    roleChecks: {
      "clinical.pm": "\u7F3A\u5931\u8BBF\u89C6\u548C\u65F6\u95F4\u51B2\u7A81\u662F\u5426\u5F71\u54CD\u4EA4\u4ED8\u8282\u70B9\uFF0C\u7531\u8C01\u8DDF\u8E2A\u81F3\u5173\u95ED\uFF1F",
      "clinical.dm": "\u975E\u8BA1\u5212\u8BBF\u89C6\u3001\u90E8\u5206\u65E5\u671F\u53CA\u91CD\u590D\u8BB0\u5F55\u80FD\u5426\u56DE\u6EAF\u5230\u5404\u81EA\u7684\u539F\u59CB\u5B9E\u4F8B\uFF1F",
      "clinical.stats": "\u90E8\u5206\u65E5\u671F\u6216\u540C\u65E5\u4E8B\u4EF6\u662F\u5426\u4F1A\u6539\u53D8\u5206\u6790\u7A97\u5F52\u5C5E\uFF0C\u6392\u5E8F\u4F9D\u636E\u662F\u5426\u660E\u786E\uFF1F",
      "clinical.qc": "\u80FD\u5426\u72EC\u7ACB\u91CD\u5EFA\u65F6\u95F4\u7EBF\uFF0C\u6838\u5BF9\u540C\u65E5\u3001\u7F3A\u65F6\u548C\u9006\u5E8F\u4E8B\u4EF6\uFF1F"
    },
    actions: {
      VISIT_ORDER: "\u6309\u65B9\u6848\u8BBF\u89C6\u987A\u5E8F\u590D\u6838\u53D7\u8BD5\u8005\u6982\u51B5\uFF0C\u660E\u786E\u975E\u8BA1\u5212\u8BBF\u89C6\u7684\u5C55\u793A\u4F4D\u7F6E\u3002",
      EVENT_ORDER: "\u6309\u5B9E\u9645\u4E8B\u4EF6\u65F6\u95F4\u6838\u5BF9\u987A\u5E8F\uFF0C\u4FDD\u7559\u539F\u59CB\u8BBF\u89C6\u6807\u8BC6\u5E76\u5355\u5217\u672A\u77E5\u65F6\u95F4\u3002",
      REVIEW_TIMELINE: "\u65F6\u95F4\u4E0E\u8BBF\u89C6\u987A\u5E8F\u51B2\u7A81\u65F6\u4FDD\u7559\u4E24\u9879\u8BC1\u636E\uFF0C\u4EA4\u4EBA\u5DE5\u590D\u6838\u3002"
    }
  },
  {
    pluginId: "ec-clinical-dm-viz",
    rolesByScenario: { "viz.denominator": ["clinical.dm", "clinical.stats"] },
    roleChecks: {
      "clinical.dm": "\u4E2D\u5FC3\u8F6C\u79FB\u3001\u91CD\u590D\u8BBF\u89C6\u548C\u7F3A\u5931\u6807\u8BC6\u662F\u5426\u9020\u6210\u91CD\u590D\u6216\u9057\u6F0F\uFF1F",
      "clinical.stats": "\u5206\u6790\u96C6\u3001\u5206\u6BCD\u5355\u4F4D\u548C\u6C47\u603B\u5C42\u6B21\u662F\u5426\u4E0E\u6279\u51C6\u7684\u7EDF\u8BA1\u53E3\u5F84\u4E00\u81F4\uFF1F"
    },
    actions: {
      OBSERVATIONS: "\u6309\u89C2\u5BDF\u8BB0\u5F55\u6838\u5BF9\u5206\u6BCD\uFF0C\u6807\u660E\u5355\u4F4D\u548C\u5206\u6790\u65F6\u95F4\u7A97\u3002",
      UNIQUE_SUBJECTS: "\u6309\u6388\u6743\u5206\u6790\u4EBA\u7FA4\u548C\u53D7\u8BD5\u8005\u552F\u4E00\u952E\u53BB\u91CD\uFF0C\u590D\u6838\u91CD\u590D\u8BBF\u89C6\u4E0E\u8DE8\u4E2D\u5FC3\u8BA1\u6570\u3002",
      UNIQUE_VISITS: "\u6309\u53D7\u8BD5\u8005\u53CA\u8BBF\u89C6\u5B9E\u4F8B\u590D\u5408\u952E\u590D\u6838\u5206\u6BCD\uFF0C\u4FDD\u7559\u771F\u5B9E\u91CD\u590D\u8BBF\u89C6\u3002"
    }
  },
  {
    pluginId: "edc-build",
    rolesByScenario: { "build.field": ["clinical.edc-builder"] },
    roleChecks: {
      "clinical.edc-builder": "\u91CD\u590D\u5B9E\u4F8B\u3001\u6761\u4EF6\u53CD\u8F6C\u548C\u7248\u672C\u8FC1\u79FB\u540E\uFF0C\u65E2\u6709\u503C\u4E0E\u5F55\u5165\u9650\u5236\u80FD\u5426\u4FDD\u7559\uFF1F"
    },
    actions: {
      ALWAYS_VISIBLE: "\u590D\u6838\u5B57\u6BB5\u5E94\u59CB\u7EC8\u663E\u793A\u7684\u4F9D\u636E\uFF0C\u68C0\u67E5\u91CD\u590D\u8868\u5355\u548C\u5386\u53F2\u8BB0\u5F55\u3002",
      CONDITIONAL_DISPLAY: "\u4EC5\u62DF\u5B9A\u6761\u4EF6\u663E\u793A\u914D\u7F6E\uFF0C\u56DE\u653E\u89E6\u53D1\u3001\u672A\u89E6\u53D1\u4E0E\u64A4\u9500\u89E6\u53D1\u65F6\u7684\u5386\u53F2\u503C\u5904\u7406\u3002",
      READ_ONLY: "\u6838\u5BF9\u53EA\u8BFB\u5B57\u6BB5\u7684\u6765\u6E90\u4E0E\u5199\u5165\u8D23\u4EFB\uFF0C\u786E\u8BA4\u4EBA\u5DE5\u5F55\u5165\u548C\u5BFC\u5165\u8DEF\u5F84\u7B26\u5408\u8BBE\u8BA1\u3002"
    }
  }
];
function invalid5() {
  throw new Error("CLINICAL_CORRECTION_INVALID");
}
function closed(value, expected) {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== expected.length) invalid5();
  for (const key of expected) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) invalid5();
  }
}
function controlledId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value) || /^(any|all|null|undefined|unknown|wildcard)$/i.test(value)) invalid5();
}
function scopeProfile(scope, pluginId) {
  controlledId(scope.scenario);
  const profile = profiles.find((p) => Object.hasOwn(p.rolesByScenario, scope.scenario));
  if (!profile || pluginId !== void 0 && pluginId !== profile.pluginId || !profile.rolesByScenario[scope.scenario].includes(scope.roleId)) invalid5();
  for (const key of dimensions) {
    controlledId(scope[key]);
    const aggregate = profile.pluginId === "ec-clinical-dm-viz" && (key === "visit" || key === "form");
    if (aggregate ? scope[key] !== "NA" : /^na$/i.test(scope[key])) invalid5();
  }
  return profile;
}
function action(profile, value) {
  if (typeof value !== "string" || !Object.hasOwn(profile.actions, value)) invalid5();
  return profile.actions[value];
}
function parseClinicalCorrection(value, pluginId) {
  try {
    closed(value, keys);
  } catch {
    closed(value, keysWithRoleVersion);
  }
  const validated = value;
  if (validated.roleVersion !== void 0) controlledId(validated.roleVersion);
  const profile = scopeProfile(validated, pluginId);
  if (!reasons.includes(validated.reasonCode) || validated.before === validated.after) invalid5();
  action(profile, validated.before);
  action(profile, validated.after);
  return Object.freeze({ ...validated });
}

// src/learning.ts
var boundedReference = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);
var identifierReference = (value) => typeof value === "string" && value.length > 0 && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);
var SOURCE_EVENT_KINDS = [
  "run.failed",
  "run.unknown",
  "program.revised",
  "qc.completed",
  "business.clarified",
  "run.succeeded",
  "decision.approved",
  "revision.manual_edited",
  "review.commented"
];
var SIGNAL_CLINICAL_KEYS = /* @__PURE__ */ new Set(["roleId", "scenario", "roleVersion", "artifactRef", "artifactDigest", "clinical"]);
var SIGNAL_SUMMARY_KEYS = /* @__PURE__ */ new Set(["kind", "runId", "eventId", "contributor", "projectionVersion", "inputDigest", "artifactDigest"]);
function isSignalClinicalSemantics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys2 = Object.keys(value);
  if (keys2.length !== 1 || keys2[0] !== "clinical") return false;
  const clinical = value.clinical;
  return Boolean(clinical) && typeof clinical === "object" && !Array.isArray(clinical);
}
function normalizeSignalSummary(value, event2) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const summary = value;
  if (Object.keys(summary).some((key) => !SIGNAL_SUMMARY_KEYS.has(key))) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (typeof summary.kind !== "string" || !SOURCE_EVENT_KINDS.includes(summary.kind) || summary.kind !== event2.kind) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (!boundedReference(summary.runId) || summary.runId !== event2.runId) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  for (const key of ["eventId", "contributor", "projectionVersion"]) {
    if (summary[key] !== void 0 && !identifierReference(summary[key])) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  }
  for (const key of ["inputDigest", "artifactDigest"]) {
    if (summary[key] !== void 0 && !/^[a-f0-9]{64}$/.test(String(summary[key]))) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  }
  return Object.freeze({
    kind: summary.kind,
    runId: summary.runId,
    ...summary.eventId !== void 0 ? { eventId: summary.eventId } : {},
    ...summary.contributor !== void 0 ? { contributor: summary.contributor } : {},
    ...summary.projectionVersion !== void 0 ? { projectionVersion: summary.projectionVersion } : {},
    ...summary.inputDigest !== void 0 ? { inputDigest: summary.inputDigest } : {},
    ...summary.artifactDigest !== void 0 ? { artifactDigest: summary.artifactDigest } : {}
  });
}
function parseSignalClinicalSemantics(value, event2) {
  const semantics = value;
  const fields = semantics.clinical;
  if (Object.keys(fields).some((key) => !SIGNAL_CLINICAL_KEYS.has(key))) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (!boundedReference(fields.roleId)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (typeof fields.artifactRef !== "string" || !/^[a-f0-9]{64}$/.test(fields.artifactRef) || !boundedReference(fields.artifactDigest)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (fields.scenario !== void 0 && !boundedReference(fields.scenario)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (fields.roleVersion !== void 0 && !boundedReference(fields.roleVersion)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const clinical = Object.freeze({
    roleId: fields.roleId,
    ...fields.scenario !== void 0 ? { scenario: fields.scenario } : {},
    ...fields.roleVersion !== void 0 ? { roleVersion: fields.roleVersion } : {},
    artifactRef: fields.artifactRef,
    artifactDigest: fields.artifactDigest,
    clinical: normalizeSignalSummary(fields.clinical, event2)
  });
  return Object.freeze({ clinical });
}
function validSemantics(semantics, topRunId) {
  if (!semantics || typeof semantics !== "object" || Array.isArray(semantics)) return false;
  const value = semantics;
  if (Object.keys(value).some((key) => key !== "note" && key !== "evidence" && key !== "clinical")) return false;
  if (typeof value.note !== "string" || value.note.length > 2e3 || value.note.trim() === "") return false;
  const evidence = value.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const record = evidence;
  if (record.artifactRef !== void 0 && (value.clinical === void 0 || !record.artifactDigest || typeof record.artifactRef !== "string" || !/^[a-f0-9]{64}$/.test(record.artifactRef))) return false;
  if (Object.keys(record).some(
    (key) => key !== "runId" && !["correctionId", "reviewId", "artifactDigest", "artifactRef", "inputDigest"].includes(key)
  ))
    return false;
  if (!boundedReference(record.runId) || record.runId !== topRunId) return false;
  if (["correctionId", "reviewId", "artifactDigest", "artifactRef", "inputDigest"].some(
    (key) => record[key] !== void 0 && !boundedReference(record[key])
  ))
    return false;
  return true;
}
function parseLearningCaseSourceEvent(value, pluginId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const event2 = value;
  if (typeof event2.eventId !== "string" || typeof event2.contributor !== "string" || typeof event2.projectionVersion !== "string" || typeof event2.runId !== "string" || !SOURCE_EVENT_KINDS.includes(String(event2.kind)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  identifier(event2.eventId);
  identifier(event2.contributor);
  identifier(event2.projectionVersion);
  if (event2.runId.length > 160) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event2.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(String(event2.inputDigest)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event2.artifactDigest !== void 0 && !boundedReference(event2.artifactDigest))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event2.payloadVersion !== void 0 && event2.payloadVersion !== 2) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  let semantics;
  if (event2.semantics !== void 0) {
    if (isSignalClinicalSemantics(event2.semantics)) {
      semantics = parseSignalClinicalSemantics(event2.semantics, event2);
    } else {
      if (!validSemantics(event2.semantics, event2.runId)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
      semantics = event2.semantics;
      if ("clinical" in semantics) {
        const evidence = semantics.evidence;
        if (event2.payloadVersion !== 2 || event2.kind !== "revision.manual_edited" || event2.contributor !== "platform-control" || event2.projectionVersion !== "l01-case/1" || !boundedReference(evidence.correctionId) || evidence.reviewId !== void 0 || event2.eventId !== `revision:${event2.runId}:correction:${evidence.correctionId}` || evidence.inputDigest !== event2.inputDigest || evidence.artifactDigest !== event2.artifactDigest)
          throw new Error("LEARNING_CASE_SOURCE_INVALID");
        let clinical;
        try {
          clinical = parseClinicalCorrection(semantics.clinical, pluginId);
        } catch {
          throw new Error("LEARNING_CASE_SOURCE_INVALID");
        }
        if (semantics.note !== clinical.reasonCode) throw new Error("LEARNING_CASE_SOURCE_INVALID");
        semantics = { note: clinical.reasonCode, evidence: { ...evidence }, clinical };
      }
    }
  }
  return {
    eventId: event2.eventId,
    contributor: event2.contributor,
    projectionVersion: event2.projectionVersion,
    kind: event2.kind,
    runId: event2.runId,
    ...event2.inputDigest !== void 0 ? { inputDigest: String(event2.inputDigest) } : {},
    ...event2.artifactDigest !== void 0 ? { artifactDigest: String(event2.artifactDigest) } : {},
    ...event2.payloadVersion !== void 0 ? { payloadVersion: event2.payloadVersion } : {},
    ...semantics !== void 0 ? { semantics } : {}
  };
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
  const invalid6 = resultsContractInvalid(receipt.results);
  if (invalid6) return invalid6;
  if (exitEvidenceInvalid(receipt)) return { ok: false, reason: "EXIT_EVIDENCE_INVALID" };
  return { ok: true };
}
function receiptDigest(receipt) {
  return sha(canonical(receipt));
}
function bindRequestCandidate(request, record) {
  return request.knowledgeId === record.knowledgeId && request.revision === record.revision && request.candidateDigest === record.contentDigest;
}
function executionPlanDigest(binding2) {
  return sha({ plan: binding2 });
}
function runtimeBundleDigest(binding2) {
  return sha({
    bundle: {
      validatorId: binding2.validatorId,
      validatorVersion: binding2.validatorVersion,
      validatorDigest: binding2.validatorDigest,
      caseSetDigest: binding2.caseSetDigest
    }
  });
}
function isPermissionExpired(permission, nowMs2 = Date.now()) {
  const expires = Date.parse(permission.expiresAt);
  return Number.isFinite(expires) && nowMs2 >= expires;
}
function verifyValidationReceiptV2(request, receipt, nowMs2 = Date.now()) {
  const permission = request.receiptPermission;
  if (!permission || permission.requestId !== request.requestId) return { ok: false, reason: "PERMISSION_BINDING_MISMATCH" };
  if (isPermissionExpired(permission, nowMs2)) return { ok: false, reason: "PERMISSION_EXPIRED" };
  if (receipt.executionEpoch !== request.executionEpoch || permission.executionEpoch !== request.executionEpoch)
    return { ok: false, reason: "EPOCH_MISMATCH" };
  if (receipt.executorId !== permission.issuedTo || receipt.permissionId !== permission.permissionId || receipt.nonce !== permission.nonce)
    return { ok: false, reason: "EXECUTOR_MISMATCH" };
  if (receipt.requestId !== request.requestId || receipt.requestDigest !== requestDigest(request))
    return { ok: false, reason: "REQUEST_BINDING_MISMATCH" };
  const invalid6 = resultsContractInvalid(receipt.results);
  if (invalid6) return invalid6;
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
import { randomUUID as randomUUID9 } from "node:crypto";

// src/learning/clinical-review.ts
var CLINICAL_REVIEW_REQUIRED = "CLINICAL_REVIEW_REQUIRED";
var SIGNAL_CLINICAL_KEYS2 = /* @__PURE__ */ new Set(["roleId", "scenario", "roleVersion", "artifactRef", "artifactDigest", "clinical"]);
var SIGNAL_SUMMARY_KEYS2 = /* @__PURE__ */ new Set(["kind", "runId", "eventId", "contributor", "projectionVersion", "inputDigest", "artifactDigest"]);
var boundedReference2 = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);
var identifierReference2 = (value) => typeof value === "string" && value.length > 0 && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);
function readSignalClinical(semantics, event2) {
  const keys2 = Object.keys(semantics);
  if (keys2.length !== 1 || keys2[0] !== "clinical") throw new Error();
  const fields = semantics.clinical;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error();
  const record = fields;
  if (Object.keys(record).some((key) => !SIGNAL_CLINICAL_KEYS2.has(key))) throw new Error();
  if (!boundedReference2(record.roleId)) throw new Error();
  if (typeof record.artifactRef !== "string" || !/^[a-f0-9]{64}$/.test(record.artifactRef)) throw new Error();
  if (!boundedReference2(record.artifactDigest)) throw new Error();
  if (record.scenario !== void 0 && !boundedReference2(record.scenario)) throw new Error();
  if (record.roleVersion !== void 0 && !boundedReference2(record.roleVersion)) throw new Error();
  const summary = record.clinical;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) throw new Error();
  const s = summary;
  if (Object.keys(s).some((key) => !SIGNAL_SUMMARY_KEYS2.has(key))) throw new Error();
  if (typeof s.kind !== "string" || s.kind !== event2.kind) throw new Error();
  if (!boundedReference2(s.runId) || s.runId !== event2.runId) throw new Error();
  for (const key of ["eventId", "contributor", "projectionVersion"]) {
    if (s[key] !== void 0 && !identifierReference2(s[key])) throw new Error();
  }
  for (const key of ["inputDigest", "artifactDigest"]) {
    if (s[key] !== void 0 && !/^[a-f0-9]{64}$/.test(String(s[key]))) throw new Error();
  }
  return record;
}
function markerKey(record) {
  return "clinical-source:" + digest([record.orgId ?? "", record.region ?? "", record.knowledgeId]);
}
function binding(record, source, actor = source.proposal?.proposedBy) {
  return digest([
    source.orgId,
    source.region,
    source.projectId,
    source.pluginId,
    source.caseId,
    source.sourceEvent,
    actor,
    record.knowledgeId,
    record.revision,
    record.contentDigest
  ]);
}
function bindClinicalSource(store, record, source, actor) {
  if (source.sourceEvent.semantics?.clinical !== void 0)
    store.saveSnapshot(markerKey(record), binding(record, source, actor));
}
function reviewSource(store, record) {
  const source = store.learningCaseByKnowledgeId(record.knowledgeId, {
    orgId: record.orgId ?? "",
    region: record.region ?? ""
  });
  const marker = store.optionalSnapshot(markerKey(record));
  const semantics = source?.sourceEvent?.semantics;
  const clinical = marker !== void 0 || semantics?.clinical !== void 0 || semantics?.evidence?.artifactRef !== void 0;
  return { source, clinical, marker };
}
function deferClinicalActivation(store, record, receiptId) {
  if (!reviewSource(store, record).clinical) return false;
  store.event(record.knowledgeId, record.revision, CLINICAL_REVIEW_REQUIRED, {
    receiptId,
    contentDigest: record.contentDigest
  }, { orgId: record.orgId ?? "", region: record.region ?? "" });
  return true;
}
function requireClinicalReviewer(record, origin, principal, authority, scope) {
  try {
    const { source, marker } = origin;
    if (principal.kind !== "operator" || !authority || !source || source.status !== "PROPOSED" || !source.proposal || source.proposal.knowledgeId !== record.knowledgeId || source.proposal.revision !== record.revision || source.proposal.sourceCaseId !== source.caseId || record.scope !== "plugin" || source.pluginId !== record.pluginId || source.orgId !== record.orgId || source.region !== record.region || principal.orgId !== source.orgId || principal.region !== source.region || principal.pluginIds !== void 0 && (!Array.isArray(principal.pluginIds) || !principal.pluginIds.includes(source.pluginId))) throw new Error();
    const { actorId } = principal;
    const { orgId, region, pluginId, projectId, proposal } = source;
    identifier(proposal.proposedBy);
    if (proposal.proposedBy === actorId) throw new Error();
    const sourceBinding = binding(record, source);
    if (marker !== void 0 && marker !== sourceBinding) throw new Error("KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH");
    const parsedSourceEvent = parseLearningCaseSourceEvent(source.sourceEvent, pluginId);
    const { runId } = parsedSourceEvent;
    const runtimeSemantics = parsedSourceEvent.semantics;
    let correctionId;
    let artifactRef;
    let artifactDigest;
    let clinical;
    if (runtimeSemantics?.evidence !== void 0) {
      const evidence = runtimeSemantics.evidence;
      const correctionClinical = runtimeSemantics.clinical;
      if (!projectId || !correctionClinical?.roleId || !evidence.correctionId || !evidence.artifactRef || !evidence.artifactDigest || !/^[a-f0-9]{64}$/.test(evidence.artifactDigest)) throw new Error();
      correctionId = evidence.correctionId;
      artifactRef = evidence.artifactRef;
      artifactDigest = evidence.artifactDigest;
      clinical = correctionClinical;
    } else {
      if (!projectId || !runtimeSemantics) throw new Error();
      const signal = readSignalClinical(runtimeSemantics, parsedSourceEvent);
      clinical = signal;
      artifactRef = signal.artifactRef;
      artifactDigest = signal.artifactDigest;
    }
    if (!projectId) throw new Error();
    const roleId = clinical.roleId;
    const ids = {
      actorId,
      orgId,
      region,
      projectId,
      pluginId,
      runId,
      ...correctionId !== void 0 ? { correctionId } : {},
      roleId
    };
    for (const value of Object.values(ids)) if (value !== void 0) identifier(value);
    const input = Object.freeze({
      ...ids,
      scenario: clinical.scenario,
      ...clinical.roleVersion !== void 0 ? { roleVersion: clinical.roleVersion } : {},
      artifactRef,
      artifactDigest,
      clinical: Object.freeze(clinical)
    });
    if (scope && scope(input) !== true) throw new Error();
    const proof = authority(input);
    if (proof instanceof Promise) {
      void proof.catch(() => void 0);
      throw new Error();
    }
    const { source: directory, capturedAt, expiresAt } = proof;
    const now = Date.now();
    if (typeof directory !== "string" || !directory.trim() || directory.length > 256 || typeof capturedAt !== "string" || typeof expiresAt !== "string" || !(Date.parse(capturedAt) <= now && now < Date.parse(expiresAt))) throw new Error();
    return {
      roleId,
      scenario: clinical.scenario,
      ...clinical.roleVersion !== void 0 ? { roleVersion: clinical.roleVersion } : {},
      sourceBinding,
      sourceDigest: digest(source.sourceEvent),
      contentDigest: record.contentDigest,
      source: directory,
      capturedAt,
      expiresAt
    };
  } catch (error) {
    if (error instanceof Error && error.message === "KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH") throw error;
    throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
  }
}
function hasClinicalReview(store, record, source, reviewerId) {
  const semantics = source?.sourceEvent?.semantics;
  const clinical = semantics?.clinical;
  const artifactRef = semantics?.evidence?.artifactRef ?? clinical?.artifactRef;
  if (!source?.proposal || source.status !== "PROPOSED" || source.proposal.revision !== record.revision || source.proposal.sourceCaseId !== source.caseId || source.proposal.knowledgeId !== record.knowledgeId || !clinical?.roleId || !artifactRef || source.pluginId !== record.pluginId || source.orgId !== record.orgId || source.region !== record.region) return false;
  const { orgId, region } = source;
  const sourceBinding = binding(record, source);
  for (let offset = 0; ; offset += 200) {
    const page = store.recentEvents(record.knowledgeId, offset, 200, { orgId, region });
    for (const event2 of page) {
      if (event2.revision !== record.revision || event2.operation !== "KNOWLEDGE_REVIEW_ACCEPTED") continue;
      const { acceptedBy, acceptedByKind, clinicalReview: proof, receiptDigests } = event2.details ?? {};
      if (acceptedByKind === "operator" && acceptedBy && acceptedBy !== source.proposal.proposedBy && (reviewerId === void 0 || reviewerId === acceptedBy) && proof?.sourceBinding === sourceBinding && proof.contentDigest === record.contentDigest && proof.sourceDigest === digest(source.sourceEvent) && proof.roleId === clinical.roleId && // 岗位维度核对：新回执必须同场景；旧回执（无 scenario）保持既有兼容行为；个案带 roleVersion 时必须一致。
      (proof.scenario === void 0 || proof.scenario === clinical.scenario) && (clinical.roleVersion === void 0 || proof.roleVersion === clinical.roleVersion) && Array.isArray(receiptDigests) && receiptDigests.length === 1 && /^[a-f0-9]{64}$/.test(receiptDigests[0]))
        return true;
    }
    if (page.length < 200) return false;
  }
}

// src/review-evidence.ts
function receiptMatches(receipt, row, record) {
  return row.source === "cross-process" && receipt.receiptDigest === row.id && receipt.requestId === row.requestId && receipt.knowledgeId === record.knowledgeId && receipt.revision === record.revision && receipt.pluginId === record.pluginId && receipt.executorId === row.executorId && receipt.validationScope === row.scope;
}
function applied(store, record, row, receipt, now) {
  if (!row.requestId || !row.permissionId || !row.requestDigest || receipt.outcome !== "ACTIVATED" && (receipt.outcome !== CLINICAL_REVIEW_REQUIRED || !reviewSource(store, record).clinical)) return false;
  const request = store.validationRequest(row.requestId);
  const permission = store.receiptPermission(row.permissionId);
  const body = request?.body;
  const at = Date.parse(receipt.appliedAt);
  return !!request && !!permission && !!body && at <= now && at >= Date.parse(request.issuedAt) && at >= Date.parse(permission.issuedAt) && at < Date.parse(permission.expiresAt) && request.orgId === (record.orgId ?? "") && request.region === (record.region ?? "") && request.pluginId === record.pluginId && (!record.projectId || request.projectId === record.projectId) && request.knowledgeId === record.knowledgeId && request.revision === record.revision && request.candidateDigest === record.contentDigest && request.executionEpoch === row.executionEpoch && body.requestId === row.requestId && body.candidateDigest === record.contentDigest && body.knowledgeId === record.knowledgeId && body.revision === record.revision && body.pluginId === record.pluginId && body.executionEpoch === row.executionEpoch && body.receiptPermission?.permissionId === row.permissionId && requestDigest(body) === row.requestDigest && permission.requestId === row.requestId && permission.executionEpoch === row.executionEpoch && permission.issuedTo === row.executorId && permission.consumedBy === receipt.receiptDigest && permission.consumedAt === receipt.appliedAt;
}
function openRevalidation(store, record) {
  const db = store.getConnection?.();
  if (!db) {
    const row = store.revalidationList(record.knowledgeId, "OPEN").find((r) => r.revision === record.revision && (r.orgId ?? "") === (record.orgId ?? "") && (r.region ?? "") === (record.region ?? ""));
    return row ? row.requestId ?? "OPEN" : void 0;
  }
  const rows = db.query(
    "SELECT request_id FROM knowledge_revalidation_requests WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND state='OPEN' ORDER BY created_at DESC LIMIT 1",
    [record.orgId ?? "", record.region ?? "", record.knowledgeId, record.revision]
  );
  return rows.length ? String(rows[0].request_id) : void 0;
}
function pending(store, record) {
  const db = store.getConnection?.();
  if (!db) return false;
  const keys2 = [record.orgId ?? "", record.region ?? "", record.knowledgeId, record.revision];
  return db.query(
    `SELECT 1 FROM knowledge_validation_requests q WHERE q.org_id=? AND q.region=? AND q.knowledge_id=? AND q.revision=?
     AND q.candidate_digest=? AND NOT EXISTS (SELECT 1 FROM knowledge_receipts r WHERE r.request_id=q.request_id
       AND r.knowledge_id=q.knowledge_id AND r.revision=q.revision AND r.plugin_id=q.plugin_id) LIMIT 1`,
    [...keys2, record.contentDigest]
  ).length > 0;
}
function reviewEvidence(store, record, revalidationRequestId) {
  const now = Date.now();
  const namespace = { orgId: record.orgId ?? "", region: record.region ?? "" };
  const rows = store.validationsFor(record.knowledgeId, record.revision, namespace).filter((row2) => belongsToRevision(row2, record));
  const receipts = store.receiptsFor(record.knowledgeId, record.revision, namespace).filter((receipt) => rows.some((row2) => receiptMatches(receipt, row2, record)));
  const outcome = (value) => ({ validation: { outcome: value }, receipts });
  if (openRevalidation(store, record) !== revalidationRequestId || pending(store, record) || store.releaseWithdrawal(record.knowledgeId, record.revision, { orgId: record.orgId ?? "", region: record.region ?? "" }))
    return outcome("STALE");
  if (!rows.length) return outcome("UNKNOWN");
  const time = (row2) => row2.recordedAt === void 0 ? -Infinity : Date.parse(row2.recordedAt);
  if (rows.some((row2) => !(time(row2) <= now) || row2.finishedAt !== void 0 && !(Date.parse(row2.finishedAt) <= now)))
    return outcome("STALE");
  rows.sort((a, b) => time(b) - time(a) || Number(a.passed) - Number(b.passed) || (a.id < b.id ? 1 : -1));
  const row = rows[0];
  if (revalidationRequestId && row.revalidationRequestId !== revalidationRequestId) return outcome("STALE");
  if (row.expiresAt !== void 0 && !(Date.parse(row.expiresAt) > now)) return outcome("STALE");
  if (!row.passed || row.scope !== "CONTENT_CLAIMS" || record.kind === "project_decision") return outcome("FAILED");
  const cross = row.source === "cross-process";
  if (cross && !receipts.some((r) => receiptMatches(r, row, record) && applied(store, record, row, r, now)))
    return outcome("FAILED");
  return {
    executorId: row.executorId,
    validation: {
      outcome: "PASSED",
      scope: row.scope,
      source: cross ? "cross-process" : "in-process",
      requestId: cross ? row.requestId : row.id,
      candidateDigest: record.contentDigest,
      receiptDigest: cross ? row.id : row.receiptDigest ?? digest(row),
      ...row.recordedAt ? { recordedAt: row.recordedAt } : {},
      ...row.expiresAt ? { expiresAt: row.expiresAt } : {}
    },
    receipts
  };
}

// src/feedback-ledger.ts
import { randomUUID as randomUUID8 } from "node:crypto";
function recordFeedback(store, deps, context, principal, input) {
  validateContext(context);
  const parsed = validateFeedbackInput(input);
  deps.ensureLearningEnabled(context);
  identifier(principal.actorId);
  deps.get(context, parsed.knowledgeId);
  const namespace = { orgId: context.orgId ?? "", region: context.region ?? "" };
  const feedback2 = {
    feedbackId: randomUUID8(),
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
    const target = store.get(parsed.knowledgeId, parsed.revision, namespace);
    if (!target || !deps.visible(context, target)) throw new Error("KNOWLEDGE_NOT_FOUND");
    if (parsed.kind === "VALIDATED") {
      const activated = store.receiptsFor(parsed.knowledgeId, parsed.revision, namespace).some((receipt) => receipt.pluginId === context.pluginId && receipt.outcome === "ACTIVATED");
      if (!activated) throw new Error("FEEDBACK_VALIDATION_EVIDENCE_REQUIRED");
    }
    if (parsed.kind === "CORRECTED" && principal.kind !== "operator")
      throw new Error("FEEDBACK_CORRECTION_PRINCIPAL_INVALID");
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
      const corrections = store.feedbackCounts(parsed.knowledgeId, parsed.revision, namespace).CORRECTED;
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
    // K-05：反馈清单按上下文命名空间过滤（knowledge_feedback 行键是 '' 口径）。
    namespace: { orgId: context.orgId ?? "", region: context.region ?? "" },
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
  const namespace = { orgId: context.orgId ?? "", region: context.region ?? "" };
  const stored = store.get(input.knowledgeId, revision, namespace);
  if (!stored || !deps.visible(context, stored)) throw new Error("KNOWLEDGE_NOT_FOUND");
  const request = {
    requestId: randomUUID8(),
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
      }, namespace);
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
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error("KNOWLEDGE_REVALIDATION_NOT_ALLOWED");
  const namespace = { orgId: context.orgId ?? "", region: context.region ?? "" };
  store.transaction(() => {
    const request = store.getConnection().query(
      "SELECT knowledge_id,revision,created_at FROM knowledge_revalidation_requests WHERE request_id=? AND org_id=? AND region=? AND plugin_id=? AND state='OPEN' FOR UPDATE",
      [requestId, namespace.orgId, namespace.region, context.pluginId]
    )[0];
    if (!request) throw new Error("KNOWLEDGE_REVALIDATION_NOT_FOUND");
    const record = deps.get(context, String(request.knowledge_id), Number(request.revision));
    const { validation: validation2 } = reviewEvidence(store, record, requestId);
    if (validation2.outcome !== "PASSED" || !validation2.recordedAt || !(Date.parse(validation2.recordedAt) >= Date.parse(String(request.created_at)))) throw new Error("REVALIDATION_REQUIRED");
    store.revalidationClose(requestId, (/* @__PURE__ */ new Date()).toISOString());
    store.event(record.knowledgeId, record.revision, "REVALIDATION_RESOLVED", {
      requestId,
      resolvedBy: principal.actorId,
      receiptDigest: validation2.receiptDigest
    }, namespace);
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
function releasePolicyUsable(policy, need, nowMs2 = Date.now()) {
  if (!policy) return { ok: false, reason: "RELEASE_POLICY_MISSING" };
  if (typeof policy.policyVersion !== "string" || !policy.policyVersion.trim()) return { ok: false, reason: "RELEASE_POLICY_INVALID" };
  if (typeof policy.approvedBy !== "string" || !policy.approvedBy.trim()) return { ok: false, reason: "RELEASE_POLICY_UNAPPROVED" };
  if (policy.expiresAt !== void 0) {
    const expires = Date.parse(policy.expiresAt);
    if (!Number.isFinite(expires) || nowMs2 >= expires) return { ok: false, reason: "RELEASE_POLICY_EXPIRED" };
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
function assertReleaseAuthority(principal, action2) {
  if (!principal || typeof principal !== "object") throw new Error("RELEASE_POLICY_DENIED");
  identifier(principal.actorId);
  if (principal.kind !== "operator") throw new Error(`RELEASE_AUTHORITY_REQUIRED:${action2}`);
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
  const releaseId = randomUUID9();
  for (const raw of input.entries) {
    if (typeof raw?.knowledgeId !== "string" || !Number.isSafeInteger(raw?.revision) || raw.revision < 1)
      throw new Error("RELEASE_ENTRIES_INVALID");
    if (seen.has(raw.knowledgeId)) throw new Error("RELEASE_ENTRY_DUPLICATE");
    seen.add(raw.knowledgeId);
    const record = store.get(raw.knowledgeId, raw.revision, { orgId: principal.orgId, region: principal.region });
    if (!record || record.state !== "ACTIVE") throw new Error("RELEASE_ENTRY_NOT_ACTIVE");
    if (record.scope !== "plugin" || record.pluginId !== input.pluginId) throw new Error("RELEASE_ENTRY_PLUGIN_MISMATCH");
    if ((record.orgId ?? "") !== (principal.orgId ?? "") || (record.region ?? "") !== (principal.region ?? ""))
      throw new Error("RELEASE_ENTRY_TENANT_MISMATCH");
    const origin = reviewSource(store, record);
    if (origin.clinical && !hasClinicalReview(store, record, origin.source)) throw new Error("RELEASE_ENTRY_NOT_ACTIVE");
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
function recordWithdrawalImpact(store, principal, release, byEntry) {
  const context = {
    pluginId: release.pluginId,
    orgId: release.orgId,
    region: release.region
  };
  const deps = {
    // v21（STG-08）：撤回影响链的修订读取按 release 租户命名空间限定——跨租户同 id@rev 各自成行时，
    // 无租户的全局读会取到先插入的他租户行，把复评请求/影响范围套错租户。
    get: (_context, id, revision) => {
      const record = revision === void 0 ? store.get(id, void 0, { orgId: release.orgId, region: release.region }) : store.get(id, revision, { orgId: release.orgId, region: release.region });
      if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
      return record;
    },
    visible: () => true,
    ensureLearningEnabled: () => {
    },
    autoRecallThreshold: void 0
  };
  const createdAt = (/* @__PURE__ */ new Date()).toISOString();
  store.transaction(() => {
    for (const entry of release.entries) {
      const record = store.get(entry.knowledgeId, entry.revision, { orgId: release.orgId, region: release.region });
      const affectedReleaseIds = [...byEntry.get(`${entry.knowledgeId}@${entry.revision}`) ?? []];
      const scope = {
        audiences: [release.audience],
        regions: [release.region],
        projects: record?.projectId !== void 0 && record.projectId !== "" ? [record.projectId] : []
      };
      store.impactIndexInsert({
        impactId: randomUUID9(),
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
  return store.transaction(() => {
    store.releaseWithdraw(releaseId, release.entries, reason, parsedCode);
    const tenant = { orgId: principal.orgId, region: principal.region };
    const byEntry = new Map(release.entries.map((e) => [`${e.knowledgeId}@${e.revision}`, /* @__PURE__ */ new Set()]));
    const affected = /* @__PURE__ */ new Set();
    let after;
    const limit = 200;
    for (; ; ) {
      const page = store.releasesList(tenant, release.pluginId, { state: "CURRENT", limit, after });
      for (const other of page) {
        if (other.releaseId === releaseId) continue;
        for (const entry of other.entries) {
          const matches = byEntry.get(`${entry.knowledgeId}@${entry.revision}`);
          if (!matches) continue;
          matches.add(other.releaseId);
          affected.add(other.releaseId);
        }
      }
      if (page.length < limit) break;
      const last = page[page.length - 1];
      if (last.releaseId === after?.releaseId) throw new Error("RELEASE_CURSOR_STALLED");
      after = { createdAt: last.createdAt, releaseId: last.releaseId };
    }
    recordWithdrawalImpact(store, principal, release, byEntry);
    return { releaseId, entries: release.entries, affectedReleases: [...affected], code: parsedCode };
  });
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
function releasesList2(store, principal, input) {
  identifier(input.pluginId);
  if (input.state !== void 0 && !["CURRENT", "WITHDRAWN"].includes(input.state)) throw new Error("RELEASE_STATE_INVALID");
  if (input.after !== void 0 && (typeof input.after?.createdAt !== "string" || !input.after.createdAt || input.after.createdAt.length > 64 || typeof input.after.releaseId !== "string" || !input.after.releaseId || input.after.releaseId.length > 256)) throw new Error("RELEASE_CURSOR_INVALID");
  return store.releasesList({ orgId: principal.orgId, region: principal.region }, input.pluginId, {
    ...input.after !== void 0 ? { after: input.after } : {},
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
  const release = store.releaseGet(releaseId, true);
  if (!release || release.orgId !== (principal.orgId ?? "") || release.region !== (principal.region ?? "")) return void 0;
  const withdrawnEntries = release.withdrawnEntries ?? release.entries.filter((entry) => store.releaseWithdrawal(entry.knowledgeId, entry.revision, { orgId: release.orgId, region: release.region })).map(({ knowledgeId, revision }) => ({ knowledgeId, revision }));
  return { ...release, withdrawnEntries };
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
  return context.orgId === record.orgId && context.region === record.region;
}
function releaseOf(store, context, record) {
  const pluginId = record.pluginId;
  if (!pluginId) return void 0;
  const tenant = { orgId: context.orgId, region: context.region };
  const pointer = store.releasePointer(pluginId, tenant);
  const active = pointer && store.releaseGet(pointer.releaseId);
  const matches = (entry) => entry.knowledgeId === record.knowledgeId && entry.revision === record.revision && entry.contentDigest === record.contentDigest;
  const current = active && active.pluginId === pluginId && active.manifestDigest === pointer?.manifestDigest && active.orgId === (tenant.orgId ?? "") && active.region === (tenant.region ?? "") && active.entries.some(matches) ? active : void 0;
  const containing = current ?? store.releasesList(tenant, pluginId, { limit: 200 }).find((release) => release.entries.some(matches));
  if (!containing) return void 0;
  const withdrawal = store.releaseWithdrawal(record.knowledgeId, record.revision, { orgId: record.orgId ?? "", region: record.region ?? "" });
  const withdrawn = containing.state === "WITHDRAWN" || withdrawal !== void 0;
  return {
    releaseId: containing.releaseId,
    pointerVersion: pointer?.version ?? 0,
    ...current && !withdrawn ? { manifestDigest: current.manifestDigest, stage: current.stage } : {},
    state: withdrawn ? "WITHDRAWN" : "CURRENT",
    ...withdrawal ? { withdrawnReason: withdrawal.reason } : {}
  };
}
function receiptsOf(store, record, matched) {
  const receipts = matched.map((receipt) => ({
    receiptDigest: receipt.receiptDigest,
    requestId: receipt.requestId,
    pluginId: receipt.pluginId,
    revision: receipt.revision,
    outcome: receipt.outcome,
    appliedAt: receipt.appliedAt
  }));
  const acceptedEvents = store.recentEvents(record.knowledgeId, 0, 200, { orgId: record.orgId ?? "default", region: record.region ?? "default" }).filter((event2) => event2.revision === record.revision && event2.operation === "KNOWLEDGE_REVIEW_ACCEPTED").map((event2) => {
    const details = event2.details ?? {};
    return {
      acceptedBy: typeof details.acceptedBy === "string" ? details.acceptedBy : "",
      receiptDigests: Array.isArray(details.receiptDigests) ? details.receiptDigests.filter((value) => typeof value === "string") : [],
      at: event2.createdAt
    };
  });
  return { receipts, acceptedEvents };
}
function viewOf(store, record, context, origin) {
  const { validation: validation2, receipts: matched } = reviewEvidence(store, record);
  const learning = origin.source;
  const source = learning && (learning.orgId ?? "") === (record.orgId ?? "") && (learning.region ?? "") === (record.region ?? "") && (learning.pluginId === record.pluginId || !learning.pluginId && !record.orgId && !record.region) && (!record.projectId || record.projectId === learning.projectId) ? learning : void 0;
  const proposal = source?.proposal;
  const release = releaseOf(store, context, record);
  const { receipts, acceptedEvents } = receiptsOf(store, record, matched);
  return {
    candidateId: record.knowledgeId,
    contentDigest: record.contentDigest,
    revision: record.revision,
    lifecycle: record.state === "ACTIVE" ? "ACTIVE" : validation2?.outcome === "PASSED" ? "VALIDATED" : "CANDIDATE",
    form: formOfRecord(record),
    ...record.createdAt ? { createdAt: record.createdAt } : {},
    ...record.pluginId ? { pluginId: record.pluginId } : {},
    ...record.projectId ? { projectId: record.projectId } : {},
    ...origin.clinical ? { projectId: source?.projectId, clinicalRoleId: source?.sourceEvent.semantics?.clinical?.roleId } : {},
    ...record.eventRef?.runId ? { runId: record.eventRef.runId } : {},
    ...validation2 ? { validation: validation2 } : {},
    ...source ? { sourceCaseId: source.caseId } : {},
    ...proposal?.syntheticCases?.length ? { syntheticCases: proposal.syntheticCases } : {},
    ...proposal?.hygiene ? { hygiene: proposal.hygiene } : {},
    ...release ? { release } : {},
    ...receipts.length ? { receipts } : {},
    ...acceptedEvents.length ? { acceptedEvents } : {}
  };
}
function* reviewRecords(store, tenant, options) {
  if (options.candidateId !== void 0) {
    yield store.get(options.candidateId, void 0, tenant);
    return;
  }
  const pageSize = 32;
  let after;
  for (; ; ) {
    const rows = store.listByStates(REVIEW_STATES, tenant, pageSize, {
      projectId: options.projectId,
      pluginId: options.pluginId,
      after
    });
    yield* rows;
    if (rows.length < pageSize) return;
    const { knowledgeId, revision } = rows[rows.length - 1];
    after = { knowledgeId, revision };
  }
}
function reviewCandidates(store, context, principal, options = {}, authority, scope) {
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (options.candidateId !== void 0) identifier(options.candidateId);
  const limit = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit, 500) : 200;
  const tenant = { orgId: context.orgId ?? "", region: context.region ?? "" };
  const views = [];
  for (const record of reviewRecords(store, tenant, options)) {
    if (!record || !tenantVisible(context, record) || record.state !== "ACTIVE" && record.state !== "CANDIDATE" || options.pluginId !== void 0 && record.pluginId !== options.pluginId) continue;
    const origin = reviewSource(store, record);
    const projectId = origin.clinical ? origin.source?.projectId : record.projectId;
    if (options.projectId !== void 0 && options.projectId !== projectId) continue;
    if (origin.clinical) {
      if (context.projectId !== void 0 && context.projectId !== projectId) continue;
      try {
        requireClinicalReviewer(record, origin, principal, authority, scope);
      } catch {
        continue;
      }
    }
    views.push(viewOf(store, record, context, origin));
    if (views.length === limit) break;
  }
  return views;
}
function acceptReviewCandidate(store, context, principal, candidateId, expectedRevision, authority, scope) {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("KNOWLEDGE_REVIEW_REVISION_INVALID");
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error("KNOWLEDGE_NOT_FOUND");
  const namespace = { orgId: context.orgId ?? "", region: context.region ?? "" };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
      [candidateId, namespace.orgId, namespace.region]
    );
    const target = store.get(candidateId, void 0, namespace);
    if (!target || !tenantVisible(context, target)) throw new Error("KNOWLEDGE_NOT_FOUND");
    const origin = reviewSource(store, target);
    if (origin.clinical && context.projectId !== void 0 && context.projectId !== origin.source?.projectId)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    let clinicalReview;
    try {
      clinicalReview = origin.clinical ? requireClinicalReviewer(target, origin, principal, authority, scope) : void 0;
    } catch (error) {
      if (error instanceof Error && error.message === "KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH")
        throw new Error(target.state === "ACTIVE" ? "KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED" : "KNOWLEDGE_REVIEW_NOT_ALLOWED");
      throw error;
    }
    if (target.revision !== expectedRevision) throw new Error("KNOWLEDGE_REVIEW_REVISION_CONFLICT");
    if (target.state !== "ACTIVE" && target.state !== "CANDIDATE") throw new Error("KNOWLEDGE_REVIEW_STATE_INVALID");
    if (target.kind === "project_decision") throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
    const { validation: validation2, executorId } = reviewEvidence(store, target);
    if (executorId === principal.actorId || executorId === "operator:" + principal.actorId)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    if (validation2.outcome !== "PASSED" || !validation2.receiptDigest) throw new Error("KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED");
    if (target.state === "ACTIVE") {
      if (origin.clinical && !hasClinicalReview(store, target, origin.source))
        throw new Error("KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED");
      return viewOf(store, target, context, origin);
    }
    const receiptDigests = [validation2.receiptDigest];
    const evidence = activationEvidence({
      knowledgeId: candidateId,
      candidateRevision: expectedRevision,
      content: target,
      claims: target.claims ?? [],
      coverage: { suiteId: "operator-review", suiteVersion: "1", caseIds: receiptDigests }
    });
    store.supersedeActive(candidateId, expectedRevision, namespace);
    store.setState(candidateId, expectedRevision, "ACTIVE", {
      source: "operator-review",
      acceptedBy: principal.actorId,
      receiptDigests,
      form: formOfRecord(target),
      activationEvidence: evidence
    }, namespace);
    store.event(candidateId, expectedRevision, "KNOWLEDGE_REVIEW_ACCEPTED", {
      acceptedBy: principal.actorId,
      acceptedByKind: principal.kind,
      ...clinicalReview ? { clinicalReview } : {},
      receiptDigests,
      form: formOfRecord(target)
    }, namespace);
    return viewOf(store, store.get(candidateId, expectedRevision, namespace), context, origin);
  });
}
function setCandidateState(store, context, principal, candidateId, expectedRevision, state, reason, code, authority, scope) {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("KNOWLEDGE_REVIEW_REVISION_INVALID");
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (!["CONFLICT", "REVOKED", "SUPERSEDED"].includes(state) || typeof reason !== "string" || !reason.trim())
    throw new Error("KNOWLEDGE_TRANSITION_INVALID");
  const disposition = state;
  const parsedCode = code === void 0 ? void 0 : validateRevocationCode(code);
  const namespace = { orgId: context.orgId ?? "", region: context.region ?? "" };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
      [candidateId, namespace.orgId, namespace.region]
    );
    const target = store.get(candidateId, void 0, namespace);
    if (!target || !tenantVisible(context, target)) throw new Error("KNOWLEDGE_NOT_FOUND");
    const origin = reviewSource(store, target);
    if (origin.clinical && context.projectId !== void 0 && context.projectId !== origin.source?.projectId)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    if (origin.clinical) {
      try {
        requireClinicalReviewer(target, origin, principal, authority, scope);
      } catch (error) {
        if (error instanceof Error && error.message === "KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH")
          throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
        throw error;
      }
    }
    if (target.revision !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
    if (target.state !== "CANDIDATE" && target.state !== "ACTIVE") throw new Error("KNOWLEDGE_REVIEW_STATE_INVALID");
    store.setState(candidateId, expectedRevision, disposition, {
      source: "operator-review",
      state: disposition,
      previousState: target.state,
      reason,
      actorId: principal.actorId,
      ...parsedCode !== void 0 ? { code: parsedCode } : {}
    }, namespace);
    return { ...viewOf(store, store.get(candidateId, expectedRevision, namespace), context, origin), state: disposition };
  });
}

// src/personal.ts
import { randomUUID as randomUUID10 } from "node:crypto";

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
  const text2 = value.normalize("NFKC");
  if (schema.valueType === "enum") {
    if (!schema.allowed?.includes(text2)) throw new Error("PREFERENCE_VALUE_INVALID");
    return text2;
  }
  if (!LOCALE_PATTERN.test(text2) || text2.length > 16) throw new Error("PREFERENCE_VALUE_INVALID");
  return text2;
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
    draftId: randomUUID10(),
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
import { randomUUID as randomUUID11 } from "node:crypto";
function learningCaseScoped(store, context, caseId) {
  const record = store.learningCaseGet(caseId);
  if (!record || record.orgId !== (context.orgId ?? "") || record.region !== (context.region ?? "") || record.pluginId !== context.pluginId || record.projectId !== context.projectId)
    return void 0;
  return record;
}
function learningCaseVisible(store, context, caseId) {
  const record = learningCaseScoped(store, context, caseId);
  if (!record) throw new Error("LEARNING_CASE_NOT_FOUND");
  return record;
}
function learningCaseOpen(store, context, input) {
  validateContext(context);
  const sourceEvent = parseLearningCaseSourceEvent(input.sourceEvent, context.pluginId);
  if (sourceEvent.semantics?.clinical && !context.projectId) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  identifier(input.hypothesisKey);
  if (input.category !== void 0 && (typeof input.category !== "string" || !input.category.trim() || input.category.length > 160))
    throw new Error("LEARNING_CASE_INVALID");
  const fingerprint = (event2) => {
    const { semantics, ...identity } = event2;
    return digest(semantics && !semantics.clinical ? { ...identity, semantics: { evidence: semantics.evidence } } : event2);
  };
  const replay = (caseId) => {
    const record2 = learningCaseVisible(store, context, caseId);
    if (record2.category !== input.category || fingerprint(record2.sourceEvent) !== fingerprint(sourceEvent))
      throw new Error("LEARNING_CASE_EVENT_CONFLICT");
    return { case: record2, duplicate: true };
  };
  const existing = store.learningCaseByEventKey(context, context.pluginId, sourceEvent.eventId, input.hypothesisKey);
  if (existing) return replay(existing.caseId);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const record = {
    caseId: randomUUID11(),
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
    if (raced) return replay(raced.caseId);
    throw error;
  }
  return { case: record, duplicate: false };
}
function learningCases(store, context, options = {}) {
  validateContext(context);
  if (options.caseId !== void 0) {
    identifier(options.caseId);
    const record = learningCaseScoped(store, context, options.caseId);
    if (!record || options.status !== void 0 && record.status !== options.status) return [];
    return [record];
  }
  return store.learningCasesList(context, context.pluginId, options);
}
function learningCaseDispose(store, context, caseId, disposition, reason, principal, expectedUpdatedAt) {
  validateContext(context);
  identifier(caseId);
  const record = learningCaseVisible(store, context, caseId);
  if (record.status === "PROPOSED") throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
  if (!["NO_REUSABLE", "PENDING", "CONFLICT"].includes(disposition)) throw new Error("LEARNING_DISPOSITION_INVALID");
  if (reason !== void 0 && (typeof reason !== "string" || !reason.trim() || reason.length > 200 || reason.includes("\0")) || (disposition === "CONFLICT" || record.status === "CONFLICT" || disposition === "PENDING" && record.status !== "PENDING") && !reason)
    throw new Error("LEARNING_DISPOSITION_INVALID");
  if (expectedUpdatedAt !== void 0 && expectedUpdatedAt !== record.updatedAt) throw new Error("LEARNING_CASE_STALE");
  if (record.status === disposition && reason === void 0) return record;
  if ((process.env.NODE_ENV === "production" || record.status === "CONFLICT" || disposition === "PENDING") && expectedUpdatedAt === void 0) throw new Error("LEARNING_CASE_VERSION_REQUIRED");
  if (process.env.NODE_ENV === "production" && !principal?.actorId?.trim())
    throw new Error("LEARNING_CASE_ACTOR_REQUIRED");
  return store.learningCaseUpdateStatus(caseId, disposition, record.proposal, {
    expectedUpdatedAt: record.updatedAt,
    actorId: principal?.actorId ?? "local:knowledge-service",
    actorKind: principal ? principal.kind ?? "agent" : "service",
    ...reason === void 0 ? {} : { reason }
  });
}
function requireVerifiedCorrection(record) {
  const { semantics } = record.sourceEvent;
  if (!semantics?.clinical) return;
  const shape = semantics;
  const artifactRef = shape.evidence?.artifactRef ?? shape.clinical?.artifactRef;
  if (typeof artifactRef !== "string" || artifactRef.trim() === "")
    throw new Error("LEARNING_CASE_EVIDENCE_UNVERIFIED");
}
function proposeFromCase(store, capture, context, principal, input) {
  validateContext(context);
  identifier(principal.actorId);
  identifier(input.idempotencyKey);
  if (input.contributionConfirmed !== true) throw new Error("LEARNING_CONTRIBUTION_NOT_CONFIRMED");
  const source = learningCaseVisible(store, context, input.caseId);
  requireVerifiedCorrection(source);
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
    if (existing.caseId !== source.caseId || existing.draftDigest !== draftDigest) throw new Error("LEARNING_PROPOSAL_CONFLICT");
    return {
      knowledgeId: existing.knowledgeId,
      revision: existing.revision,
      contentDigest: existing.contentDigest,
      duplicate: true,
      caseId: existing.caseId
    };
  }
  if (source.status !== "PENDING") throw new Error(source.status === "PROPOSED" ? "LEARNING_CASE_ALREADY_PROPOSED" : "LEARNING_CASE_NOT_OPEN");
  const captureContext = { pluginId: context.pluginId, orgId: context.orgId, region: context.region };
  const candidate = capture(captureContext, {
    ...normalized,
    eventRef: {
      kind: source.sourceEvent.kind,
      runId: source.sourceEvent.runId,
      ...source.sourceEvent.inputDigest !== void 0 ? { inputDigest: source.sourceEvent.inputDigest } : {},
      at: (/* @__PURE__ */ new Date()).toISOString()
    }
  });
  const clinical = source.sourceEvent.semantics?.clinical;
  store.learningProposalInsert({
    orgId: context.orgId,
    region: context.region,
    idempotencyKey: input.idempotencyKey,
    caseId: source.caseId,
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    contentDigest: candidate.contentDigest,
    draftDigest,
    ...clinical ? {
      roleId: clinical.roleId,
      scenario: clinical.scenario,
      ...clinical.roleVersion !== void 0 ? { roleVersion: clinical.roleVersion } : {}
    } : {}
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

// src/learning/clinical-patterns.ts
function correction(record) {
  if (record.sourceEvent.semantics?.clinical === void 0) return void 0;
  identifier(record.projectId);
  return parseLearningCaseSourceEvent(record.sourceEvent, record.pluginId).semantics.clinical;
}
var conceptKeys = ["dictionaryId", "dictionaryVersion", "baselineClass", "visit", "form", "field", "condition"];
function approvedConcepts(record, proof, now) {
  const mapping = proof.mapping;
  if (mapping === void 0) return process.env.NODE_ENV === "production" ? void 0 : null;
  if (mapping?.state !== "APPROVED") return void 0;
  const { notBeforeMs, expiresAtMs, concepts, bindingDigest } = mapping;
  if (!Number.isSafeInteger(notBeforeMs) || !Number.isSafeInteger(expiresAtMs) || notBeforeMs < 0 || notBeforeMs > now || expiresAtMs <= now) return void 0;
  if (!concepts || typeof concepts !== "object" || Array.isArray(concepts) || Object.keys(concepts).length !== conceptKeys.length || !proof.reviewerId || proof.reviewerId === record.proposal?.proposedBy || typeof proof.contentDigest !== "string" || !/^[a-f0-9]{64}$/.test(proof.contentDigest))
    throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
  const terms = Object.fromEntries(conceptKeys.map((key) => {
    const field = Object.getOwnPropertyDescriptor(concepts, key);
    const value = field?.value;
    if (!field?.enumerable || typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value) || /^(?:NA|ANY|ALL|UNKNOWN|UNDEFINED|NULL|WILDCARD|UNMAPPED|UNSPECIFIED|OTHER|TBD)$/i.test(value))
      throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
    return [key, value];
  }));
  const { orgId, region, pluginId, projectId, caseId, sourceEvent } = record;
  if (bindingDigest !== digest([
    "clinical-mapping-v1",
    orgId,
    region,
    pluginId,
    projectId,
    caseId,
    proof.familyId,
    proof.knowledgeId,
    proof.revision,
    digest(sourceEvent),
    proof.contentDigest,
    proof.reviewerId,
    notBeforeMs,
    expiresAtMs,
    terms
  ])) throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
  return digest(terms);
}
function counts() {
  return { families: /* @__PURE__ */ new Set(), caseCount: 0 };
}
function summarizeClinicalPatterns(records, resolveEvidence) {
  if (typeof resolveEvidence !== "function") throw new Error("CLINICAL_PATTERN_FORBIDDEN");
  const now = Date.now();
  const lineage = /* @__PURE__ */ new Map();
  const holdouts = /* @__PURE__ */ new Set();
  const groups = /* @__PURE__ */ new Map();
  const actionsByContext = /* @__PURE__ */ new Map();
  const seen = /* @__PURE__ */ new Map();
  const authorized = records.map((record) => {
    const proof = resolveEvidence(record);
    if (!proof || proof.authorized !== true) throw new Error("CLINICAL_PATTERN_FORBIDDEN");
    const { orgId, region, projectId, caseId } = record;
    if (proof.caseId !== caseId || orgId !== records[0].orgId || region !== records[0].region)
      throw new Error("CLINICAL_PATTERN_SCOPE_MISMATCH");
    for (const value of [orgId, region, projectId, caseId, proof.familyId]) identifier(value);
    if (/^(?:NA|ANY|UNKNOWN|ALL|UNDEFINED|NULL|WILDCARD)$/i.test(proof.familyId))
      throw new Error("CLINICAL_PATTERN_LINEAGE_INVALID");
    if (lineage.has(projectId) && lineage.get(projectId) !== proof.familyId)
      throw new Error("CLINICAL_PATTERN_LINEAGE_INVALID");
    lineage.set(projectId, proof.familyId);
    if (proof.use === "HOLDOUT") holdouts.add(proof.familyId);
    return { record, proof };
  });
  for (const { record, proof } of authorized) {
    const { status, proposal, pluginId, orgId, region, projectId, caseId, sourceEvent } = record;
    const { familyId } = proof;
    if (proof.use !== "LEARNING" || holdouts.has(familyId) || proof.independent !== true || proof.original !== true || proof.state !== "ACTIVE" || status !== "PROPOSED" || !proposal) continue;
    if (proposal.sourceCaseId !== caseId || proposal.knowledgeId !== proof.knowledgeId || proposal.revision !== proof.revision || !Number.isSafeInteger(proof.revision) || proof.revision < 1)
      throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
    identifier(proof.knowledgeId);
    const c = correction(record);
    if (!c || !sourceEvent.semantics?.evidence.artifactRef) continue;
    const { roleId, scenario, edc, before, after } = c;
    const mapped = approvedConcepts(record, proof, now);
    if (mapped === void 0) continue;
    const fingerprint = digest([pluginId, projectId, sourceEvent.runId, sourceEvent.eventId, c, mapped]);
    const ids = [digest(["case", caseId]), digest(["correction", sourceEvent.semantics.evidence.correctionId])];
    if (ids.some((id) => seen.has(id) && seen.get(id) !== fingerprint))
      throw new Error("CLINICAL_PATTERN_DUPLICATE_MISMATCH");
    const replay = ids.some((id) => seen.has(id));
    for (const id of ids) seen.set(id, fingerprint);
    if (replay) continue;
    const dimensions2 = [orgId, region, pluginId, roleId, scenario, edc, before];
    const groupKey = mapped === null ? digest(["clinical-pattern-v1", ...dimensions2]) : digest(["clinical-pattern-v2", ...dimensions2, mapped]);
    const contextKey = mapped === null ? groupKey : digest(["clinical-conflict-v1", orgId, region, pluginId, scenario, edc, before, mapped]);
    const contextActions = actionsByContext.get(contextKey) ?? /* @__PURE__ */ new Set();
    contextActions.add(after);
    actionsByContext.set(contextKey, contextActions);
    const group = groups.get(groupKey) ?? {
      basis: mapped === null ? "ACTION_ONLY" : "MAPPED_CONCEPTS",
      pluginId,
      roleId,
      scenario,
      before,
      ...counts(),
      outcomes: /* @__PURE__ */ new Map(),
      contextActions
    };
    const outcome = group.outcomes.get(after) ?? counts();
    for (const counter of [group, outcome]) {
      counter.caseCount++;
      counter.families.add(familyId);
    }
    group.outcomes.set(after, outcome);
    groups.set(groupKey, group);
  }
  return [...groups.keys()].sort().map((groupKey) => {
    const { basis, pluginId, roleId, scenario, before, caseCount, families, outcomes, contextActions } = groups.get(groupKey);
    return {
      groupKey,
      basis,
      pluginId,
      roleId,
      scenario,
      before,
      caseCount,
      familyCount: families.size,
      state: "PENDING",
      reason: contextActions.size > 1 ? "CONFLICT" : families.size < 2 ? "SINGLE_FAMILY" : "REVIEW",
      outcomes: [...outcomes.keys()].sort().map((after) => {
        const count = outcomes.get(after);
        return { after, caseCount: count.caseCount, familyCount: count.families.size };
      })
    };
  });
}

// src/learning/learning-signal-dispatch.ts
import { randomUUID as randomUUID12 } from "node:crypto";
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
var SHA2563 = /^[a-f0-9]{64}$/;
var boundedReference3 = (value) => value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);
function checkIdentifier(value, code) {
  if (typeof value !== "string" || !value || value.length > 160 || !IDENTIFIER.test(value)) throw new Error(code);
}
function signalArtifactRef(payload) {
  const candidate = payload.artifactRef ?? payload.inputDigest;
  if (candidate !== void 0 && SHA2563.test(candidate)) return candidate;
  return digest(candidate ?? payload.projectionVersion);
}
function signalArtifactDigest(payload) {
  const candidate = payload.artifactDigest ?? payload.projectionVersion;
  return boundedReference3(candidate) ? candidate : digest(candidate);
}
function signalClinicalSemantics(payload, context, kind) {
  const { roleId, scenario, roleVersion, projectId, pluginId } = context;
  if (typeof roleId !== "string" || !roleId.trim() || !roleId.startsWith("clinical.") || typeof projectId !== "string" || !projectId.trim() || typeof pluginId !== "string" || !pluginId.trim()) return void 0;
  if (!boundedReference3(roleId) || scenario !== void 0 && !boundedReference3(scenario) || roleVersion !== void 0 && !boundedReference3(roleVersion)) throw new Error("LEARNING_SIGNAL_INVALID");
  const clinical = Object.freeze({
    roleId,
    ...scenario !== void 0 ? { scenario } : {},
    ...roleVersion !== void 0 ? { roleVersion } : {},
    artifactRef: signalArtifactRef(payload),
    artifactDigest: signalArtifactDigest(payload),
    clinical: Object.freeze({ kind, runId: payload.runId })
  });
  return { clinical };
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
  const clinicalSemantics = signalClinicalSemantics(payload, context, sourceEventKind);
  if (clinicalSemantics !== void 0) {
    Object.assign(sourceEvent, { semantics: clinicalSemantics });
    if (Object.isExtensible(payload)) Object.assign(payload, { semantics: clinicalSemantics });
  }
  const record = {
    caseId: randomUUID12(),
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
      id: "platform.knowledge-engineer",
      names: { zh: "\u77E5\u8BC6\u5E93\u5DE5\u7A0B\u5E08", en: "Knowledge Engineer" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u81EA\u4E3B\u5904\u7406\u7CFB\u7EDF\u7ECF\u9A8C\uFF1A\u6761\u76EE\u5EFA\u6A21\u3001\u6750\u6599\u5BF9\u9F50\u4E0E\u53BB\u9879\u76EE\u5316\u3001\u7ED3\u6784\u5316\u62BD\u8C61\u3001\u5207\u5206\u68C0\u7D22\u8D28\u91CF\u3001\u8BC4\u6D4B\u53E3\u5F84\u3001\u7248\u672C\u51B2\u7A81\u6CBB\u7406\u4E0E\u6279\u91CF\u6821\u9A8C\uFF1B\u4E0D\u8C03\u53C2\u3001\u4E0D\u88C1\u5B9A\u4E1A\u52A1\u53E3\u5F84\u3001\u4E0D\u505A\u751F\u4EA7\u5B9E\u73B0\uFF0C\u53EA\u63D0\u4EA4\u5019\u9009\u4E0D\u4F2A\u9020\u72B6\u6001"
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
var RETRIEVAL_CALL_INVALID2 = "RETRIEVAL_CALL_INVALID";
var isBlank5 = (value) => value.trim() === "";
var canonical5 = (value) => JSON.stringify(value, (_key, item) => {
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
    if (!ref || isBlank5(ref.knowledgeId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) {
      throw new Error(RETRIEVAL_CALL_INVALID2);
    }
    const key = `${ref.knowledgeId}@${ref.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
  }
  return out;
}
function buildRetrievalCall(input) {
  if (isBlank5(input.callId) || isBlank5(input.runId) || isBlank5(input.roleId)) throw new Error(RETRIEVAL_CALL_INVALID2);
  if (isBlank5(input.snapshotDigest) || isBlank5(input.resultDigest)) throw new Error(RETRIEVAL_CALL_INVALID2);
  if (isBlank5(input.at)) throw new Error(RETRIEVAL_CALL_INVALID2);
  return Object.freeze({
    callId: input.callId,
    runId: input.runId,
    roleId: input.roleId,
    ...input.bindId !== void 0 && !isBlank5(input.bindId) ? { bindId: input.bindId } : {},
    snapshotDigest: input.snapshotDigest,
    query: input.query ?? "",
    filters: canonical5(input.filters ?? {}),
    resultDigest: input.resultDigest,
    hits: normalizeRefs(input.hits),
    loaded: normalizeRefs(input.loaded),
    at: input.at,
    dictionaryVersion: RETRIEVAL_DICTIONARY_VERSION,
    retrievalVersion: RETRIEVAL_PIPELINE_VERSION
  });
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
import { randomUUID as randomUUID13 } from "node:crypto";
function suiteFor(deps, pluginId, validatorId, record) {
  return deps.suites.get(`${pluginId}:${validatorId}`) ?? deps.resolveSuite?.(pluginId, validatorId, record);
}
function claimChecksValid(binding2, declaredClaims, suiteCaseIds, passedCaseIds) {
  const checks = binding2?.claimChecks;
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
  const revalidationRequestId = openRevalidation(store, record);
  if (revalidationRequestId && (principal.orgId !== record.orgId || principal.region !== record.region))
    throw new Error("KNOWLEDGE_ACTIVATION_NOT_ALLOWED");
  if (record.state !== "CANDIDATE" && !(revalidationRequestId && record.state === "ACTIVE") || record.kind === "project_decision")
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
  const binding2 = suite.coverage?.find((entry) => entry.knowledgeId === id);
  const contentBindingMatches = binding2?.candidateDigest === record.contentDigest;
  const coveredClaims = contentBindingMatches ? [...binding2?.claims ?? []] : [];
  const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
  const testsPassed = results.every((r) => r.passed);
  const evidenceEntries = binding2?.evidence ?? [];
  const passedCaseIds = new Set(results.filter((r) => r.passed).map((r) => r.id));
  const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) => entry.suiteId === suite.id && entry.suiteVersion === suite.version && entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
  const claimCheck = claimChecksValid(
    binding2,
    declaredClaims,
    new Set(suite.cases.map((testCase) => testCase.id)),
    passedCaseIds
  );
  const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 && uncoveredClaims.length === 0 && evidenceValid && claimCheck.valid;
  const validationScope = contentActivation ? "CONTENT_CLAIMS" : "TOOL_REGRESSION_ONLY";
  const receipt = {
    id: randomUUID13(),
    ...revalidationRequestId ? { revalidationRequestId } : {},
    candidateId: id,
    executorId: principal.actorId,
    revision,
    candidateDigest: record.contentDigest,
    validatorId: suite.id,
    validatorVersion: suite.version,
    caseDigest: digest(suite.cases),
    passed: testsPassed,
    contentBinding: { matched: contentBindingMatches, candidateDigest: record.contentDigest, boundDigest: binding2?.candidateDigest ?? null },
    claimEvidence: { valid: evidenceValid, entries: evidenceEntries },
    validationScope,
    claims: { declared: declaredClaims, covered: coveredClaims, uncovered: uncoveredClaims },
    results,
    recordedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  store.transaction(() => {
    const latest2 = deps.get(context, id);
    if (latest2.revision !== revision || latest2.contentDigest !== record.contentDigest || latest2.state !== record.state || openRevalidation(store, latest2) !== revalidationRequestId) {
      store.validation(receipt.id, record, { ...receipt, passed: false });
      store.event(id, revision, "VALIDATION_STALE_NOT_ACTIVATED", { receiptId: receipt.id });
      return;
    }
    const installed = suiteFor(deps, context.pluginId, validatorId, latest2);
    if (!installed || validatorDigest(installed) !== validatorDigest(suite)) {
      store.validation(receipt.id, record, { ...receipt, passed: false });
      store.event(id, revision, "VALIDATOR_CHANGED_NOT_ACTIVATED", { receiptId: receipt.id });
      return;
    }
    store.validation(receipt.id, record, receipt);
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
    const namespace = { orgId: record.orgId ?? "", region: record.region ?? "" };
    if (revalidationRequestId) {
      store.event(id, revision, "REVALIDATION_VERIFIED", { revalidationRequestId, receiptId: receipt.id }, namespace);
      return;
    }
    if (deferClinicalActivation(store, latest2, receipt.id)) return;
    store.supersedeActive(id, revision, namespace);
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
    }, namespace);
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
    requestId: randomUUID13(),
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
  const binding2 = suite.coverage?.find((entry) => entry.knowledgeId === id);
  const contentBindingMatches = binding2?.candidateDigest === record.contentDigest;
  const coveredClaims = contentBindingMatches ? [...binding2?.claims ?? []] : [];
  const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
  const testsPassed = results.every((result) => result.passed);
  const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
  const evidenceEntries = binding2?.evidence ?? [];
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
      requestId: request.requestId,
      requestDigest: receipt.requestDigest,
      executorId: receipt.executorId,
      results,
      validationScope,
      passed: testsPassed,
      ...receipt.exit !== void 0 ? { exit: receipt.exit } : {}
    });
    const latest2 = deps.get(context, id);
    if (latest2.revision !== revision || latest2.contentDigest !== record.contentDigest || latest2.state !== "CANDIDATE" || openRevalidation(store, latest2)) {
      store.event(id, revision, "VALIDATION_RECEIPT_STALE", { receiptId });
      state = latest2.state;
      reason = "VALIDATION_STALE_NOT_ACTIVATED";
      outcome = reason;
      return;
    }
    if (!testsPassed) {
      store.event(id, revision, "VALIDATION_FAILED", { receiptId, source: "cross-process" });
      state = latest2.state;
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
      state = latest2.state;
      reason = "VALIDATION_SCOPE_INSUFFICIENT";
      outcome = reason;
      return;
    }
    const namespace = { orgId: record.orgId ?? "", region: record.region ?? "" };
    if (deferClinicalActivation(store, latest2, receiptId)) {
      state = latest2.state;
      reason = outcome = CLINICAL_REVIEW_REQUIRED;
      return;
    }
    store.supersedeActive(id, revision, namespace);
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
    }, namespace);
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
  const requestId = randomUUID13();
  const issuedAt = (/* @__PURE__ */ new Date()).toISOString();
  const permission = {
    permissionId: randomUUID13(),
    issuedTo: input.executorId,
    requestId,
    executionEpoch: input.executionEpoch,
    issuedAt,
    expiresAt: new Date(Date.parse(issuedAt) + RECEIPT_PERMISSION_TTL_MS).toISOString(),
    nonce: randomUUID13()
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
    const namespace = { orgId: stored.orgId, region: stored.region };
    const validated = store.get(stored.knowledgeId, stored.revision, namespace);
    const current = store.get(stored.knowledgeId, void 0, namespace);
    if (!validated || !current) throw new Error("KNOWLEDGE_NOT_FOUND");
    if (!store.consumeReceiptPermission(permission.permissionId, receiptId, appliedAt)) {
      throw new Error("KNOWLEDGE_RECEIPT_ALREADY_APPLIED");
    }
    const withdrawal = store.releaseWithdrawal(stored.knowledgeId, stored.revision, { orgId: stored.orgId, region: stored.region });
    const drift = current.revision !== stored.revision || validated.contentDigest !== request.candidateDigest || validated.state !== "CANDIDATE" || openRevalidation(store, validated) !== void 0 || current.kind === "project_decision" || validated.kind === "project_decision" || withdrawal !== void 0;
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
    const finish = (outcome, scope, projection2, why) => {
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
        idempotencyKey: `validation:${receiptId}:${projection2}`,
        pluginId: stored.pluginId,
        knowledgeId: stored.knowledgeId,
        revision: stored.revision,
        candidateDigest: request.candidateDigest,
        kind: projection2,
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
    const binding2 = suite.coverage?.find((entry) => entry.knowledgeId === validated.knowledgeId);
    const contentBindingMatches = binding2?.candidateDigest === validated.contentDigest;
    const coveredClaims = contentBindingMatches ? [...binding2?.claims ?? []] : [];
    const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
    const testsPassed = results.length > 0 && results.every((result) => result.passed);
    const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
    const evidenceEntries = binding2?.evidence ?? [];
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
      binding2,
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
    if (deferClinicalActivation(store, validated, receiptId)) {
      finish(CLINICAL_REVIEW_REQUIRED, "CONTENT_CLAIMS", "CANDIDATE", CLINICAL_REVIEW_REQUIRED);
      return;
    }
    store.supersedeActive(stored.knowledgeId, stored.revision, namespace);
    store.setState(stored.knowledgeId, stored.revision, "ACTIVE", {
      receiptId,
      source: "cross-process",
      executorId: receipt.executorId,
      permissionId: permission.permissionId,
      validationScope: "CONTENT_CLAIMS",
      validatedClaims: declaredClaims,
      activationEvidence: evidence
    }, namespace);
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
import { randomUUID as randomUUID14 } from "node:crypto";
var FATAL_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_NOT_FOUND",
  "KNOWLEDGE_NOT_TECHNICAL_CANDIDATE",
  "KNOWLEDGE_EVIDENCE_INCOMPLETE",
  "KNOWLEDGE_VALIDATOR_NOT_REGISTERED",
  "KNOWLEDGE_VALIDATOR_TARGET_MISMATCH",
  "KNOWLEDGE_CASE_GROUPS_INCOMPLETE",
  /** Phase 0 风险边界：非低风险技术类候选不允许自动激活（用户 2026-12-21 裁定），确定性拒绝走人工复核。 */
  "KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE"
]);
function tenantOf(task) {
  return { orgId: task.orgId, region: task.region };
}
function findActiveConflicts(store, task, record) {
  const normalizedTitle = record.title.normalize("NFKC");
  const declared = (from, targetId) => Array.isArray(from.cardMeta?.conflictsWith) && from.cardMeta.conflictsWith.some((ref) => ref.knowledgeId === targetId);
  const conflicts = [];
  for (const row of store.scoped(task.pluginId, task.projectId, {
    // DEV-05：租户谓词显式传递，'' 不得折叠成 undefined（丢谓词→跨租户扫 ACTIVE）。
    // scoped 契约（K-14）：'' 上下文经 COALESCE(org_id,'')='' 只匹配 ''/NULL 旧行，绝不跨租户。
    orgId: task.orgId,
    region: task.region
  })) {
    if (row.state !== "ACTIVE" || row.knowledgeId === record.knowledgeId) continue;
    if (row.pluginId !== record.pluginId || row.scope !== record.scope) continue;
    if ((row.projectId ?? void 0) !== (record.projectId ?? void 0)) continue;
    const basis = row.title.normalize("NFKC") === normalizedTitle ? "SAME_TITLE" : declared(row, record.knowledgeId) || declared(record, row.knowledgeId) ? "DECLARED_CONFLICT" : void 0;
    if (!basis) continue;
    conflicts.push({ knowledgeId: row.knowledgeId, revision: row.revision, title: row.title, basis });
    if (conflicts.length >= 8) break;
  }
  return conflicts;
}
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
    taskId: randomUUID14(),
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
  if (!autoActivationEligible(record)) {
    store.event(task.knowledgeId, task.revision, "KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE", {
      risk: classifyKnowledgeRisk(record),
      reason: riskReasonOf(record),
      validatorId: task.validatorId
    }, tenantOf(task));
    throw new Error("KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE");
  }
  const conflicts = findActiveConflicts(store, task, record);
  if (conflicts.length > 0) {
    store.event(task.knowledgeId, task.revision, "KNOWLEDGE_CONFLICT_SUSPECTED", {
      conflictWith: conflicts,
      validatorId: task.validatorId
    }, tenantOf(task));
    return {
      requestId: `conflict-suspect:${task.knowledgeId}@${task.revision}`,
      state: "NOT_ACTIVATED",
      detail: { reason: "CONFLICT_SUSPECTED", conflictWith: conflicts }
    };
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
  const applied2 = applyValidationReceipt(store, deps, validator, {
    requestId: request.requestId,
    executionEpoch: task.executionEpoch,
    permissionId: request.receiptPermission.permissionId,
    receipt
  });
  if (applied2.state === "ACTIVE") {
    return { requestId: request.requestId, state: "ACTIVATED", detail: { receiptDigest: applied2.receiptDigest } };
  }
  return {
    requestId: request.requestId,
    state: "NOT_ACTIVATED",
    detail: { receiptDigest: applied2.receiptDigest, validationScope: applied2.validationScope, ...applied2.reason ? { reason: applied2.reason } : {} }
  };
}
async function drainValidationTasks(store, deps, options = {}) {
  const limit = options.limit ?? 5;
  const executorId = options.executorId ?? "validator:platform-auto";
  const now = options.now ?? /* @__PURE__ */ new Date();
  const leaseTtlMs = options.leaseTtlMs ?? 6e4;
  const maxAttempts = options.maxAttempts ?? 5;
  const counts2 = { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 };
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + leaseTtlMs).toISOString();
  for (let index = 0; index < limit; index += 1) {
    const task = store.validationTaskClaim(executorId, nowIso, leaseUntil);
    if (!task) break;
    counts2.claimed += 1;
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
      if (outcome.state === "ACTIVATED") counts2.activated += 1;
      else counts2.notActivated += 1;
    } catch (error) {
      const code = error instanceof Error ? error.message : "UNKNOWN";
      const reason = (code.split(":")[0] ?? "UNKNOWN").slice(0, 120);
      const dead = FATAL_CODES.has(reason) || task.attempt + 1 >= maxAttempts;
      const backoffMs = Math.min(6e4 * 2 ** Math.max(task.attempt - 1, 0), 36e5);
      const nextAttemptAt = new Date(now.getTime() + backoffMs).toISOString();
      const moved = store.validationTaskRetry(task.taskId, executorId, task.executionEpoch, nextAttemptAt, reason, dead, nowIso);
      if (!moved) continue;
      if (dead) counts2.dead += 1;
      else counts2.retried += 1;
    }
  }
  return counts2;
}

// src/scope-promotion/promote.ts
import { createHash as createHash11 } from "node:crypto";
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
  const hash = createHash11("sha256").update(canonical({ knowledgeId: source.knowledgeId, revision: source.revision, target, idempotencyKey })).digest("hex");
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
function isBlank6(value) {
  return value.trim() === "";
}
function decideActivation(request) {
  if (request.tier !== "PROJECT_DECISION" && request.tier !== "BUSINESS_REVIEW") {
    return { ok: false, code: "ACTIVATION_TIER_INVALID" };
  }
  const decidedBy = request.decidedBy.trim();
  if (decidedBy === "") return { ok: false, code: "ACTIVATION_OWNER_MISSING" };
  if (request.autonomyLevel !== "A1") return { ok: false, code: "ACTIVATION_REQUIRES_A1" };
  if (isBlank6(request.purpose) || request.objectScope.length === 0 || request.basis.length === 0 || isBlank6(request.reevaluateWhen)) {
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

// src/lens/review-detail.ts
function denied() {
  throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
}
function readReviewDetail(store, principal, input, viewerResolver, authority, scope) {
  const { actorId, kind, orgId, region } = principal;
  const { knowledgeId, revision, projectId } = input;
  if (kind !== "operator" || !orgId || !region || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return denied();
  for (const id of [actorId, orgId, region, projectId, knowledgeId]) identifier(id);
  const tenant = { orgId, region };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND org_id=? AND region=? ORDER BY revision DESC LIMIT 1 FOR SHARE",
      [knowledgeId, orgId, region]
    );
    const record = store.get(knowledgeId, void 0, tenant);
    if (!record || record.state !== "CANDIDATE" || record.revision !== revision || record.orgId !== orgId || record.region !== region) return denied();
    const origin = reviewSource(store, record);
    if ((origin.clinical ? origin.source?.projectId : record.projectId) !== projectId) return denied();
    let viewer;
    try {
      viewer = viewerResolver?.(principal);
    } catch {
      return denied();
    }
    if (!viewer || !Array.isArray(viewer.caseAuthorizations) || !viewer.caseAuthorizations.includes(knowledgeId))
      return denied();
    if (origin.clinical) {
      if (viewer.role !== "qc") return denied();
      const { executorId } = reviewEvidence(store, record);
      if (executorId === actorId || executorId === "operator:" + actorId) return denied();
      requireClinicalReviewer(record, origin, principal, authority, scope);
    } else if (scope && (!record.pluginId || scope({ pluginId: record.pluginId, projectId }) !== true)) {
      return denied();
    }
    const result = readCandidate({
      get: () => record,
      viewerResolver: () => viewer,
      now: () => (/* @__PURE__ */ new Date()).toISOString(),
      event: (id, version, operation, details) => store.event(id, version, operation, {
        ...details,
        projectId,
        ...origin.clinical ? { reviewDetail: true, contentDigest: record.contentDigest } : {}
      }, tenant)
    }, principal, input);
    return origin.clinical ? { ...result, reviewDetail: { method: record.method, contentDigest: record.contentDigest } } : result;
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
    const event2 = log[index];
    if (event2.seq !== index + 1) return false;
    const atMs = Date.parse(event2.at);
    if (Number.isNaN(atMs) || atMs < previousMs) return false;
    previousMs = atMs;
  }
  return true;
}
function maxSeqOf(log) {
  let max = 0;
  for (const event2 of log) if (event2.seq > max) max = event2.seq;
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
  if (log.some((event2) => event2.type === "REVOCATION_COMMITTED")) {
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
  const denied2 = [];
  for (const entry of input.records) {
    const barrier = input.barrierOf?.(entry.knowledgeId, entry.revision);
    if (barrier) {
      const verdict = decideCrossRegionConsumption({ ...barrier, at: input.at });
      if (!verdict.ok) {
        denied2.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: "KNOWLEDGE_CROSS_REGION_DENIED", reason: verdict.code });
        continue;
      }
    }
    const licenses = input.licensesOf(entry.knowledgeId, entry.revision);
    if (licenses.length === 0) {
      allowed.push(entry);
      continue;
    }
    if (input.consumer === void 0) {
      denied2.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: "KNOWLEDGE_CONSUMER_REQUIRED" });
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
    else denied2.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: firstCode ?? "KNOWLEDGE_CONSUMER_REQUIRED" });
  }
  return { allowed, denied: denied2 };
}

// src/residency/admission-port.ts
function createDefaultAdmissionPort() {
  return () => ({ admitted: false, refusal: "CROSS_REGION_ADMISSION_NOT_CONFIGURED" });
}

// src/service.ts
var TEMPLATE_MAX_ASSET_BYTES = 32e6;
var TEMPLATE_MAX_BASE64_CHARS = 43e6;
var HYBRID_DEFAULT_RRF_K = 60;
var HYBRID_DEFAULT_CANDIDATE_CAP = 2e3;
var HYBRID_VECTOR_TOP_K = 50;
var LEXICAL_CAPABILITY_NAMES = ["FTS5_TRIGRAM", "SCOPED_UNICODE_SUBSTRING"];
function cosineSimilarity(a, b) {
  if (a.length === 0 || a.length !== b.length) return Number.NaN;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    na += a[index] * a[index];
    nb += b[index] * b[index];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}
function resolveHybridRuntime(input) {
  const config = resolveHybridSearchConfig(input.config, input.env ?? process.env);
  if (!config.hybridSearch.enabled) return void 0;
  const rrfK = input.rrfK ?? HYBRID_DEFAULT_RRF_K;
  const candidateCap = input.candidateCap ?? HYBRID_DEFAULT_CANDIDATE_CAP;
  const gate = hybridSearchGate(input.evalBaseline, { expectedGoldenSha256: input.expectedGoldenSha256 });
  if (!gate.pass) {
    return {
      mode: "lexical-only",
      rrfK,
      candidateCap,
      degraded: [{ channel: "vector", reason: "EVAL_GATE_NOT_PASSED:" + gate.violations.join("|") }],
      capabilityNames: [...LEXICAL_CAPABILITY_NAMES],
      gateRefusal: gate.violations.join("|")
    };
  }
  const degraded = [];
  const embedding = input.embeddingProvider ? { status: "AVAILABLE", provider: input.embeddingProvider } : resolveEmbeddingChannel(config);
  if (embedding.status !== "AVAILABLE") {
    const reason = embedding.status === "DISABLED" ? embedding.reason : embedding.code;
    return {
      mode: "lexical-only",
      rrfK,
      candidateCap,
      degraded: [{ channel: "embedding", reason }],
      capabilityNames: [...LEXICAL_CAPABILITY_NAMES]
    };
  }
  const rerank = input.rerankProvider ? { status: "AVAILABLE", provider: input.rerankProvider } : resolveRerankChannel(config);
  if (rerank.status !== "AVAILABLE")
    degraded.push({ channel: "rerank", reason: rerank.status === "DISABLED" ? rerank.reason : rerank.code });
  const embeddingModel = config.embedding !== void 0 ? { modelId: config.embedding.model, dim: config.embedding.dim, version: config.embedding.version } : embedding.provider.identity;
  return {
    mode: "hybrid-app-cosine",
    // 初值：pgvector 探测在首次检索/能力查询时定（注入优先）
    rrfK,
    candidateCap,
    embedding: embedding.provider,
    ...embeddingModel ? { embeddingModel } : {},
    ...rerank.status === "AVAILABLE" ? { rerank: rerank.provider } : {},
    degraded,
    capabilityNames: [...LEXICAL_CAPABILITY_NAMES, "VECTOR_APP_COSINE"]
  };
}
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
function minimalUnknown(unknown) {
  return unknown.map(({ knowledgeId, revision, reason }) => ({ knowledgeId, revision, reason }));
}
function projectionScope(context) {
  if (!context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
  return digest(["projection-scope-v1", context.orgId ?? "", context.region ?? "", context.pluginId, context.projectId]);
}
function visibleProjection(row, pluginId, scope) {
  if (row?.pluginId !== pluginId || !row.detail || typeof row.detail !== "object") return void 0;
  const { projectionScopeV1, sourceDigest, ...detail } = row.detail;
  if (projectionScopeV1 !== scope) return void 0;
  return { ...row, detail };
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
  /** 默认/通配动态套件工厂（按 validatorId 登记）：对未显式注册同 id 工厂的插件生效；
   *  显式 registerValidatorFactory(pluginId, validatorId, ...) 优先。只由受信装配层（如知识插件
   *  cordis 初始化）注册，用于平台级自动验收策略（见 auto-validation.ts）。 */
  defaultValidatorFactories = /* @__PURE__ */ new Map();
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
  /** Phase 1 混合检索运行时：undefined = 未装配/flag off（search() 行为与现状完全一致）。 */
  hybrid;
  hybridPgvectorProbed = false;
  hybridPgvectorProbedValue = false;
  constructor(path2, options = {}) {
    this.store = typeof path2 === "string" ? new KnowledgeStore(path2) : path2;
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
    if (options.hybridSearch !== void 0) this.hybrid = resolveHybridRuntime(options.hybridSearch);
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
  captureSafeAbstract(context, input, proposedBy, expectedSourceRunId) {
    const invalid6 = { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFE_SHAPE_INVALID" };
    let parsed;
    try {
      if (!context || Object.keys(context).some((key2) => !["pluginId", "orgId", "region", "projectId", "roleId", "scenario", "roleVersion"].includes(key2))) return invalid6;
      validateContext(context);
      parsed = parseSafeCapture(input);
    } catch (error) {
      if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
      return invalid6;
    }
    if (!parsed) return invalid6;
    this.ensureLearningEnabled(context);
    if (!parsed.sourceCaseId) throw new Error("KNOWLEDGE_SOURCE_CASE_REQUIRED");
    if (!context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
    const captureProjectId = context.projectId;
    const source = learningCaseVisible(this.legacyStore, context, parsed.sourceCaseId);
    requireVerifiedCorrection(source);
    if (expectedSourceRunId !== void 0 && expectedSourceRunId !== source.sourceEvent.runId)
      throw new Error("LEARNING_CASE_NOT_FOUND");
    const actor = proposedBy ?? "tool:platform_knowledge_capture_safe";
    identifier(actor);
    const a = parsed.abstraction;
    const roleDims = { roleId: context.roleId ?? null, scenario: context.scenario ?? null, roleVersion: context.roleVersion ?? null };
    const roleDeclared = roleDims.roleId !== null || roleDims.scenario !== null || roleDims.roleVersion !== null;
    const fingerprint = digest({
      version: 3,
      actor,
      projectId: context.projectId,
      caseId: source.caseId,
      role: roleDims,
      abstraction: a,
      title: parsed.title ?? null,
      topics: parsed.topics ?? [],
      cardMeta: parsed.cardMeta ?? null
    });
    const legacyFingerprint = digest({
      version: 2,
      actor,
      projectId: context.projectId,
      caseId: source.caseId,
      abstraction: a,
      title: parsed.title ?? null,
      topics: parsed.topics ?? [],
      cardMeta: parsed.cardMeta ?? null
    });
    const matches = (receipt, current) => {
      const proposal = current.proposal;
      if (current.status !== "PROPOSED" || !proposal || proposal.proposedBy !== actor || proposal.knowledgeId !== receipt.knowledgeId || proposal.revision !== receipt.revision || proposal.sourceCaseId !== void 0 && proposal.sourceCaseId !== current.caseId) return false;
      if (receipt.fingerprint === fingerprint || !roleDeclared && receipt.fingerprint === legacyFingerprint) return true;
      if (receipt.fingerprint !== digest(a)) return false;
      const record = this.store.get(receipt.knowledgeId, receipt.revision, context);
      const body = this.safeDraft(context, receipt.knowledgeId, a, parsed.topics, parsed.cardMeta, parsed.title);
      return !!record && record.contentDigest === digest(body);
    };
    const key = "safe-capture:" + digest({ pluginId: context.pluginId, orgId: context.orgId ?? "", region: context.region ?? "", key: parsed.idempotencyKey });
    if (source.status !== "PENDING") {
      const existing = this.store.optionalSnapshot(key);
      if (existing && matches(existing, source)) {
        return {
          status: "DELIVERED",
          knowledgeId: existing.knowledgeId,
          revision: existing.revision,
          contentDigest: this.store.get(existing.knowledgeId, existing.revision, context)?.contentDigest,
          duplicate: true
        };
      }
      throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
    }
    if (!this.hygieneChecker) return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
    const knowledgeId = randomUUID15();
    let hygiene;
    let hygieneText;
    try {
      hygieneText = [
        abstractionText(a),
        parsed.title ?? "",
        ...parsed.topics ?? [],
        parsed.cardMeta ? JSON.stringify(parsed.cardMeta) : ""
      ].join("\n");
      hygiene = this.hygieneChecker({ knowledgeId, text: hygieneText, scope: "plugin" });
      if (hygiene instanceof Promise) {
        void hygiene.catch(() => void 0);
        return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
      }
    } catch {
      return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
    }
    const realHits = scanRealDataHits(hygieneText);
    const hygieneHits = mergeHygieneHits(hygiene.hits, realHits);
    if (hygiene.decision === "REJECT" || Object.keys(realHits).length > 0) {
      return { status: "NO_OUTPUT", code: "HYGIENE_REJECTED", ...Object.keys(hygieneHits).length ? { hits: hygieneHits } : {} };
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
        const current = learningCaseVisible(this.legacyStore, context, source.caseId);
        if (existing) {
          if (!matches(existing, current)) return invalid6;
          return {
            status: "DELIVERED",
            knowledgeId: existing.knowledgeId,
            revision: existing.revision,
            contentDigest: this.store.get(existing.knowledgeId, existing.revision, context)?.contentDigest,
            duplicate: true
          };
        }
        if (current.status !== "PENDING") throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
        const edc = this.sourceEdc(context, current.sourceEvent.runId);
        const body = this.safeDraft(
          { ...context, edc },
          knowledgeId,
          a,
          topics,
          parsed.cardMeta,
          parsed.title,
          this.evidenceAttributesFromProfile(captureProjectId, edc)
        );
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
          hygiene: { ...hygieneHits }
        });
        bindClinicalSource(this.legacyStore, record, current, actor);
        const approvedValidators = this.autoValidatorIds(context.pluginId);
        if (approvedValidators.length > 0 && !autoActivationEligible(record)) {
          this.store.event(record.knowledgeId, record.revision, "AUTO_VALIDATION_WITHHELD_RISK", {
            risk: classifyKnowledgeRisk(record),
            reason: riskReasonOf(record),
            validatorIds: [...approvedValidators]
          });
        } else {
          enqueueValidationTask(this.legacyStore, {
            context,
            record,
            validatorId: approvedValidators[0] ?? "",
            approvedValidatorIds: approvedValidators
          });
        }
        return { status: "DELIVERED", knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest, duplicate: false };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "LEARNING_CASE_ALREADY_PROPOSED" || message === "LEARNING_CASE_NOT_FOUND") throw error;
      return { status: "RETRY", code: "KNOWLEDGE_CAPTURE_RETRY" };
    }
  }
  safeDraft(context, knowledgeId, a, topics = [], cardMeta, title, evidenceAttributes) {
    const { pluginId, orgId, region } = context;
    const edcTags = edcTagsFromBinding(context);
    const { roleId } = context;
    return normalizeDraft({
      knowledgeId,
      scope: "plugin",
      pluginId,
      ...orgId !== void 0 ? { orgId } : {},
      ...region !== void 0 ? { region } : {},
      kind: edcTags.kind ?? "technical_method",
      ...roleId !== void 0 ? { roles: [roleId] } : {},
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
      ...cardMeta ? { cardMeta } : {},
      // KNW-15：项目档案派生的去项目化维度随草稿落盘（封闭键与取值由 normalizeDraft 的
      // parseEvidenceAttributes 单点校验并派生 evidenceTags）；undefined = 无档案/全缺省，不写入。
      ...evidenceAttributes ? { evidenceAttributes } : {}
    });
  }
  /** KNW-15：从项目档案（检索口径）派生沉淀用维度属性——只取高置信 phase/studyType；edcFamily 以
   *  本次 Run 绑定解析到的 EDC 为准（CR-03 主控裁定），绑定空才回退档案高置信 edcFamily；
   *  无档案或全缺省返回 undefined（不伪造）。档案读取/解析异常按维度未知处理（返回 undefined，
   *  不阻断 capture 与幂等重放，CR-02）；维度是平台事实，不走请求或模型输入。 */
  evidenceAttributesFromProfile(projectId, boundEdc) {
    try {
      const retrieval = this.store.profileForRetrieval(projectId);
      if (!retrieval) return void 0;
      const facts = confirmedFacts(retrieval.profile);
      const binding2 = typeof boundEdc === "string" && boundEdc.trim() !== "" ? boundEdc.trim() : void 0;
      const attributes = {
        ...binding2 !== void 0 ? { edcFamily: binding2 } : facts.edcFamily !== void 0 ? { edcFamily: facts.edcFamily } : {},
        ...facts.phase !== void 0 ? { phase: facts.phase } : {},
        ...facts.studyType !== void 0 ? { studyType: facts.studyType } : {}
      };
      return Object.keys(attributes).length > 0 ? attributes : void 0;
    } catch {
      return void 0;
    }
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
  /** WP-A：旧辅助模块（validation/release/review/personal/learning-cases/feedback-ledger 等域文件）
   *  仍按 SQLite 实现的 KnowledgeStore 形状收参，注入 PG 存储时这些路径是未收口的遗留面；
   *  断言只放宽编译期形状，不改变运行时行为，域文件收口后应删除。 */
  get legacyStore() {
    return this.store;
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
  /** 默认/通配动态验证套件工厂：按 validatorId 登记，对未显式注册同 id 工厂的插件生效
   *  （显式 plugin 工厂优先）。只由受信装配层注册；工厂本身仍按候选记录构造并绑定内容摘要。 */
  registerDefaultValidatorFactory(validatorId, factory) {
    identifier(validatorId);
    if (this.defaultValidatorFactories.has(validatorId)) throw new Error("KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED");
    this.defaultValidatorFactories.set(validatorId, factory);
    return () => {
      if (this.defaultValidatorFactories.get(validatorId) === factory) this.defaultValidatorFactories.delete(validatorId);
    };
  }
  /** 插件可自动验证的验证器 id（已安装工厂优先，显式 plugin 工厂优先于默认工厂）。空数组表示无覆盖。 */
  validatorIds(pluginId) {
    identifier(pluginId);
    const ids = /* @__PURE__ */ new Set();
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    for (const key of this.suites.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    for (const validatorId of this.defaultValidatorIdsFor(pluginId)) ids.add(validatorId);
    return [...ids].sort();
  }
  /** 默认工厂里未被同插件显式工厂覆盖的 validatorId（显式按 pluginId:validatorId 优先）。 */
  defaultValidatorIdsFor(pluginId) {
    const ids = [];
    for (const validatorId of this.defaultValidatorFactories.keys()) {
      if (!this.validatorFactories.has(`${pluginId}:${validatorId}`)) ids.push(validatorId);
    }
    return ids.sort();
  }
  /** 仅为**动态候选**入队选择验证器：只认已安装工厂（显式 plugin 工厂优先，其次默认工厂）。
   *  静态套件绑定的是已知知识 id，对新捕获的候选天然不覆盖——把它们排进任务只会产生必然失败的 DEAD 噪音。 */
  autoValidatorIds(pluginId) {
    const explicit = [];
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) explicit.push(key.slice(pluginId.length + 1));
    }
    return [.../* @__PURE__ */ new Set([...explicit.sort(), ...this.defaultValidatorIdsFor(pluginId)])];
  }
  resolveSuite(pluginId, validatorId, record) {
    const factory = this.validatorFactories.get(`${pluginId}:${validatorId}`) ?? this.defaultValidatorFactories.get(validatorId);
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
    const tenant = { orgId: context.orgId, region: context.region };
    const record = this.store.get(id, revision, tenant) ?? (context.orgId !== void 0 || context.region !== void 0 ? this.store.get(id, revision) : void 0);
    if (!record || !this.visible(context, record)) throw new Error("KNOWLEDGE_NOT_FOUND");
    return record;
  }
  /** 只读候选内容投影（operator/service）：返回 title、topics、state、claims、method 与
   *  abstraction 六字段。abstraction 从落库字段还原：applicability 取 problemSignal 按行拆分
   *  （缺省回退 preconditions），validationStrategy 取 claims[0]，limitations 取 notApplicable，
   *  syntheticCases 取 counterexamples，version 仅在默认标题中可还原、否则记为 unknown。 */
  readKnowledgeRevision(principal, input) {
    if ((principal.kind ?? "") !== "operator" && (principal.kind ?? "") !== "service") {
      throw new Error("KNOWLEDGE_READ_FORBIDDEN");
    }
    const context = {
      pluginId: input.pluginId,
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    const record = this.get(context, input.knowledgeId, input.revision);
    const claims = [...record.claims ?? []];
    const applicability = record.problemSignal ? record.problemSignal.split("\n").filter((line) => line.length > 0) : [...record.preconditions];
    const defaultTitle = /^Safe abstraction (\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(record.title);
    const syntheticCases = [];
    for (const raw of record.counterexamples) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.input === "string" && typeof parsed?.expected === "string") {
          syntheticCases.push({ input: parsed.input, expected: parsed.expected });
        }
      } catch {
      }
    }
    return {
      pluginId: input.pluginId,
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      title: record.title,
      topics: [...record.topics],
      state: record.state,
      claims,
      method: record.method,
      abstraction: {
        applicability,
        method: record.method,
        validationStrategy: claims[0] ?? "",
        limitations: [...record.notApplicable],
        syntheticCases,
        version: defaultTitle?.[1] ?? "unknown"
      }
    };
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
    const seed = parseSafeSeed(value);
    if (!seed) throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
    if (Object.keys(context).some((key) => !["pluginId", "orgId", "region", "edc", "appliesTo", "edcFamilies"].includes(key)))
      throw new Error("KNOWLEDGE_SAFE_SHAPE_INVALID");
    validateContext(context);
    const decision = checkSafeAbstraction(seed.abstraction, this.safetyChecker, seed.topics);
    if (decision === "UNAVAILABLE") throw new Error("KNOWLEDGE_SAFETY_UNAVAILABLE");
    if (decision !== "ALLOW") throw new Error("KNOWLEDGE_SAFETY_REJECTED");
    const body = this.safeDraft(context, seed.knowledgeId, seed.abstraction, seed.topics, seed.cardMeta);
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
  captureFromRunEvent(context, event2, draft) {
    if (!context.orgId || !context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
    return this.capture(context, {
      ...draft,
      eventRef: {
        kind: event2.kind,
        runId: event2.runId,
        ...event2.inputDigest !== void 0 ? { inputDigest: event2.inputDigest } : {},
        ...event2.artifactDigest !== void 0 ? { artifactDigest: event2.artifactDigest } : {},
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
    const sourceEvent = parseLearningCaseSourceEvent(input.event, context.pluginId);
    const outcome = input.disposition ?? "NO_REUSABLE_CONCLUSION";
    if (outcome !== "PENDING_ANALYSIS" && outcome !== "NO_REUSABLE_CONCLUSION")
      throw new Error("LEARNING_CASE_SOURCE_INVALID");
    const clinical = sourceEvent.semantics?.clinical;
    const eventId = clinical ? "clinical:" + digest({
      orgId: context.orgId ?? "",
      region: context.region ?? "",
      pluginId: context.pluginId,
      eventId: sourceEvent.eventId
    }) : sourceEvent.eventId;
    const { contributor, projectionVersion } = sourceEvent;
    const projectionKey = digest({ eventId, contributor, projectionVersion });
    const sourceDigest = clinical ? digest({ projectId: context.projectId, sourceEvent }) : void 0;
    const projectionScopeV1 = projectionScope(context);
    const replay = (existing) => {
      if (!visibleProjection(existing, context.pluginId, projectionScopeV1))
        throw new Error("LEARNING_CASE_EVENT_CONFLICT");
      const detail = existing.detail;
      if ((clinical || detail?.sourceDigest !== void 0) && (existing.outcome !== outcome || detail?.sourceDigest !== sourceDigest || existing.pluginId !== context.pluginId))
        throw new Error("LEARNING_CASE_EVENT_CONFLICT");
      return {
        projectionKey,
        outcome: existing.outcome,
        duplicate: true,
        ...existing.knowledgeId !== void 0 ? { knowledgeId: existing.knowledgeId } : {}
      };
    };
    const commit = () => this.store.transaction(() => {
      const existing = this.store.projection(projectionKey);
      if (existing) return replay(existing);
      this.store.recordProjection({
        projectionKey,
        pluginId: context.pluginId,
        eventId,
        contributor,
        projectionVersion,
        outcome,
        detail: {
          reason: "NO_DRAFT_SUPPLIED",
          projectionScopeV1,
          ...clinical ? { sourceDigest } : { runId: sourceEvent.runId }
        },
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      if (outcome === "PENDING_ANALYSIS") {
        const signalKind = PROJECTION_LEARNING_SIGNAL[sourceEvent.kind];
        if (signalKind) {
          const adoption = input.adoption ?? this.triageAdoption(input.event.caseId ?? input.event.sourceCaseId);
          if (adoption) {
            const gate = adoptionGate(adoption);
            if (gate !== null) return { projectionKey, outcome, duplicate: false, reason: gate };
          }
          const port = knowledgeStoreLearningCasePort(this.legacyStore);
          const dispatched = dispatchLearningSignal({
            kind: signalKind,
            payload: sourceEvent,
            context,
            port: {
              findByKey: port.findByKey,
              insertCase: (record) => port.insertCase({ ...record, sourceEvent })
            },
            ...signalKind === "run.succeeded" ? { budget: this.learningBudgetGate(context) } : {}
          });
          if (!dispatched.opened && dispatched.reason === "BUDGET_EXCEEDED")
            return { projectionKey, outcome, duplicate: false, reason: "BUDGET_EXCEEDED" };
        } else {
          learningCaseOpen(this.legacyStore, context, {
            sourceEvent,
            hypothesisKey: "PENDING_ANALYSIS"
          });
        }
      }
      return { projectionKey, outcome, duplicate: false };
    });
    try {
      return commit();
    } catch (error) {
      if (error?.code === "23505") {
        const winner = this.store.projection(projectionKey);
        if (winner) return replay(winner);
      }
      throw error;
    }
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
  /** PRJ-02/04：项目档案抽取登记——执行域插件提取的方案/ALS 档案经控制面校验后按修订登记；
   *  operator/service 治理动作，actor 取连接身份（请求体不得自报）。同输入幂等返回原修订；
   *  方案换版产生新修订并对该项目下已有知识记 INPUT_PROTOCOL_CHANGED（经 store 影响口落库）。 */
  registerProfileExtraction(principal, input) {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED");
    const impact = { recordChangeImpact: (entry) => this.store.recordChangeImpact(entry) };
    return this.store.registerProfileExtraction({ ...input, actor: principal.actorId }, impact);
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
   *  提炼为候选（候选仍走 capture/validate，不可由模型自报通过）。只读，在分页前按组织、区域、插件、项目等值过滤。 */
  listProjections(context, options = {}) {
    validateContext(context);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    if (!context.projectId) return [];
    const scope = projectionScope(context);
    return this.store.projectionsFor(context.pluginId, limit, options.outcome, scope).map((row) => visibleProjection(row, context.pluginId, scope)).filter((row) => row !== void 0);
  }
  /** R5：分析主体认领一条待分析投影（经认证的 principal 派生 claimant，不接受请求体自报）。
   *  认领后仍需产出候选或显式 NO_REUSABLE_CONCLUSION；outbox delivered 不等于学习完成。 */
  claimProjection(context, projectionKey, principal) {
    validateContext(context);
    identifier(projectionKey);
    identifier(principal.actorId);
    if (!context.projectId || principal.orgId !== context.orgId || principal.region !== context.region || principal.pluginIds !== void 0 && !principal.pluginIds.includes(context.pluginId)) return void 0;
    const scope = projectionScope(context);
    if (!visibleProjection(this.store.projection(projectionKey), context.pluginId, scope)) return void 0;
    if (!this.store.claimProjection(projectionKey, principal.actorId, (/* @__PURE__ */ new Date()).toISOString(), scope)) return void 0;
    return visibleProjection(this.store.projection(projectionKey), context.pluginId, scope);
  }
  /** R5 指标：投递数、待分析（未认领）、已认领、候选产出、明确不产出。不把 delivered 当完成。 */
  projectionMetrics(context) {
    validateContext(context);
    if (!context.projectId) return { delivered: 0, pendingAnalysis: 0, claimed: 0, candidate: 0, noReusable: 0 };
    return this.store.projectionMetrics(context.pluginId, projectionScope(context));
  }
  importSeeds(pluginId, packageVersion, records) {
    identifier(pluginId);
    identifier(packageVersion);
    if (!Array.isArray(records) || records.length > 1e3) throw new Error("KNOWLEDGE_SAFE_SHAPE_INVALID");
    const normalized = records.map((value) => {
      const seed = parseSafeSeed(value);
      if (!seed) throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
      const decision = checkSafeAbstraction(seed.abstraction, this.safetyChecker, seed.topics);
      if (decision === "UNAVAILABLE") throw new Error("KNOWLEDGE_SAFETY_UNAVAILABLE");
      if (decision !== "ALLOW") throw new Error("KNOWLEDGE_SAFETY_REJECTED");
      return this.safeDraft({ pluginId }, seed.knowledgeId, seed.abstraction, seed.topics, seed.cardMeta);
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
  /** ARCH-07：适用性未知候选如实打标（applicabilityUnknown=true），与 currencyUnknown 同款——只贴标记，
   *  不排除、不改排序、不改披露内容。 */
  withApplicabilityUnknownFlags(items, unknown) {
    if (items.length === 0 || unknown.size === 0) return [...items];
    return items.map(
      (item) => unknown.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, applicabilityUnknown: true } : item
    );
  }
  /** KNW-24：来源披露按调用方权限收窄——无权视角把来源标题/ID/计数置空并标 redacted，授权视角原样。 */
  withSourceRedaction(items, discloseSources) {
    return items.map((item) => withSourceDisclosure(item, discloseSources));
  }
  search(context, options = {}) {
    validateContext(context);
    assertNoProjectSimilarity(options);
    if (options.roleId !== void 0) identifier(options.roleId);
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
    const { narrowing, provenance } = resolveNarrowing(
      options.profile ?? retrievalProfile?.profile ?? null,
      context,
      retrievalProfile ? profileBasisOf(retrievalProfile) : void 0
    );
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, options.profile ?? retrievalProfile?.profile ?? null, context.projectId);
    const ftsEligible = this.store.ftsEnabled && terms.length > 0 && terms.every((term) => [...term].length >= 3 && !term.includes('"'));
    if (ftsEligible) {
      const match = terms.map((term) => `"${term}"`).join(" ");
      const facets = {};
      if (scenarios) facets.scenarios = [...scenarios];
      if (options.topics?.length) facets.topics = [...new Set(options.topics)];
      const lexicalFetch = (pageOffset, pageLimit) => {
        const fetched = this.store.ftsPage(match, states, context.pluginId, context.projectId, facets, pageOffset, pageLimit, {
          orgId: context.orgId,
          region: context.region
        });
        for (const item of fetched.items) this.recordRightsExpiredImpact(item);
        return fetched;
      };
      const page = collectNarrowedPage(
        lexicalFetch,
        narrowing,
        offset,
        limit,
        10,
        authority,
        provenance,
        options.roleId !== void 0 ? { roleId: options.roleId } : void 0
      );
      const hybridAug = this.hybrid === void 0 ? void 0 : this.hybridAugmentFtsPage(context, options, {
        states,
        scenarios,
        narrowing,
        authority,
        narrowingProvenance: provenance,
        page,
        offset,
        limit,
        fetchLexical: lexicalFetch
      });
      const applicabilityActive = narrowing !== null || page.exclusions.length > 0 || (page.pending?.length ?? 0) > 0;
      const roleScan2 = page.roleScan ?? emptyRoleScan();
      const discloseDetail2 = viewerSeesAuthorityDetail(options);
      const currencyUnknownIds2 = new Set((page.currencyUnknown ?? []).map((e) => `${e.knowledgeId}@${e.revision}`));
      const unknownApplicability = page.applicabilityUnknown ?? [];
      const applicabilityUnknownIds2 = new Set(unknownApplicability.map((e) => `${e.knowledgeId}@${e.revision}`));
      return {
        items: this.withSourceRedaction(
          this.withApplicabilityUnknownFlags(
            this.withCurrencyUnknownFlags(this.withRevalidationFlags(page.items), currencyUnknownIds2),
            applicabilityUnknownIds2
          ),
          discloseDetail2
        ),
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
        // ARCH-07：未知适用性候选保留在 items 内并逐条披露（不进 excludedReasons）；agent 只给原因码。
        ...unknownApplicability.length ? { applicabilityUnknown: discloseDetail2 ? unknownApplicability : minimalUnknown(unknownApplicability) } : {},
        ...discloseDetail2 && page.pending?.length ? { pendingEvidence: page.pending } : {},
        // 活库检索没有 Run 输入工件清单，排序只能按作用域/主题：如实标注，不假称场景排序。
        matched: page.total,
        ranking: "topics-only",
        ...retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {},
        // role 维度（Phase 0）：请求 roleId 时必返回过滤元数据；未覆盖显式降级标记（不静默）。
        ...options.roleId !== void 0 ? { roleFilter: roleFilterMeta(options.roleId, roleScan2) } : {},
        ...page.items.length === 0 && (applicabilityActive ? !page.truncated && (page.total === 0 || page.exclusions.length > 0) : page.total === 0) ? { reason: "FILTERS_EXCLUDED_ALL" } : {},
        // Phase 1 混合检索：融合结果整体覆盖（items/分页/摘要/能力名/元数据）；flag off 时逐字段不变。
        ...hybridAug === void 0 ? {} : {
          items: hybridAug.items,
          total: hybridAug.total,
          nextOffset: hybridAug.nextOffset,
          resultDigest: hybridAug.resultDigest,
          searchMode: hybridAug.searchMode,
          matched: hybridAug.total,
          ranking: hybridAug.ranking,
          ...hybridAug.excludedReasons !== void 0 ? { excludedReasons: hybridAug.excludedReasons } : {},
          ...hybridAug.applicabilityUnknown !== void 0 ? { applicabilityUnknown: hybridAug.applicabilityUnknown } : {},
          ...hybridAug.pendingEvidence !== void 0 ? { pendingEvidence: hybridAug.pendingEvidence } : {},
          ...options.roleId !== void 0 && hybridAug.roleFilter !== void 0 ? { roleFilter: hybridAug.roleFilter } : {},
          ...hybridAug.hybrid !== void 0 ? { hybrid: hybridAug.hybrid } : {},
          ...hybridAug.degraded.length ? { degraded: hybridAug.degraded } : {}
        }
      };
    }
    const rows = this.store.scoped(context.pluginId, context.projectId, {
      orgId: context.orgId,
      region: context.region
    });
    const applicabilityExcluded = [];
    const roleScan = emptyRoleScan();
    const pendingEvidenceRows = [];
    const applicabilityUnknown = [];
    const currencyUnknownIds = /* @__PURE__ */ new Set();
    const seen = /* @__PURE__ */ new Set(), matching = [];
    for (const row of rows) {
      if (!states.includes(row.state) || seen.has(row.knowledgeId)) continue;
      if (scenarios && row.scenarios.length && !row.scenarios.some((s) => scenarios.has(s))) continue;
      const verdict = narrowCandidate(row, { narrowing, authority, narrowingProvenance: provenance });
      if (!verdict.applicable) {
        if (verdict.exclusion.reason === "AUTHORITY_EXPIRED") this.recordRightsExpiredImpact(row);
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (options.topics?.length && !options.topics.some((t) => row.topics.includes(t))) continue;
      const text2 = canonical(row).normalize("NFKC").toLocaleLowerCase();
      if (!terms.every((term) => text2.includes(term))) continue;
      if (options.roleId !== void 0) {
        const role = roleVerdict(row, options.roleId);
        if (role.verdict === "ROLE_MISMATCH") {
          roleScan.tagged += 1;
          roleScan.mismatch += 1;
          applicabilityExcluded.push({ knowledgeId: row.knowledgeId, revision: row.revision, reason: "ROLE_NOT_APPLICABLE" });
          continue;
        }
        if (role.verdict === "APPLICABLE") roleScan.tagged += 1;
        else roleScan.untagged += 1;
      }
      seen.add(row.knowledgeId);
      if (verdict.status === "UNKNOWN") applicabilityUnknown.push(verdict.unknown);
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
    const applicabilityUnknownIds = new Set(applicabilityUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
    return {
      items: this.withSourceRedaction(
        this.withApplicabilityUnknownFlags(
          this.withCurrencyUnknownFlags(this.withRevalidationFlags(matching.slice(offset, offset + limit)), currencyUnknownIds),
          applicabilityUnknownIds
        ),
        discloseDetail
      ),
      total: matching.length,
      offset,
      nextOffset: offset + limit < matching.length ? offset + limit : null,
      resultDigest: digest(
        matching.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state }))
      ),
      searchMode: "SCOPED_UNICODE_SUBSTRING",
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      // ARCH-07：未知适用性候选保留并逐条披露（不进 excludedReasons）；agent 只给原因码。
      ...applicabilityUnknown.length ? { applicabilityUnknown: discloseDetail ? applicabilityUnknown : minimalUnknown(applicabilityUnknown) } : {},
      ...discloseDetail && pendingEvidenceRows.length ? { pendingEvidence: pendingEvidenceRows } : {},
      ...retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {},
      // role 维度（Phase 0）：请求 roleId 时必返回过滤元数据；未覆盖显式降级标记（不静默）。
      ...options.roleId !== void 0 ? { roleFilter: roleFilterMeta(options.roleId, roleScan) } : {},
      // 活库检索无 Run 输入工件清单：排序只按作用域/主题，如实标注。
      matched: matching.length,
      ranking: "topics-only",
      ...matching.length === 0 ? { reason: rows.length === 0 ? "NO_RECORD_IN_SCOPE" : "FILTERS_EXCLUDED_ALL" } : {}
    };
  }
  /** pgvector 探测（注入优先，store 探测口缺省视为无扩展 → 应用层余弦退路）。只读、惰性、缓存。 */
  hybridPgvectorAvailable() {
    if (this.hybrid?.pgvectorOverride !== void 0) return this.hybrid.pgvectorOverride;
    if (this.hybridPgvectorProbed) return this.hybridPgvectorProbedValue;
    this.hybridPgvectorProbed = true;
    this.hybridPgvectorProbedValue = typeof this.store.pgvectorAvailable === "function" ? this.store.pgvectorAvailable() === true : false;
    return this.hybridPgvectorProbedValue;
  }
  /** 检索能力名（Phase 1）：searchMode getter 保持既有枚举向后兼容；本方法按装配与探测返回完整能力名。
   *  flag off/未装配/embedding 不可用 → 词法两能力；门禁通过且向量通道在场 → 追加向量能力名。 */
  retrievalCapability() {
    if (this.hybrid === void 0 || this.hybrid.embedding === void 0) return [...LEXICAL_CAPABILITY_NAMES];
    return [...LEXICAL_CAPABILITY_NAMES, this.hybridPgvectorAvailable() ? "VECTOR_PGVECTOR" : "VECTOR_APP_COSINE"];
  }
  /** Phase 1 混合检索（flag on）：词法 + 向量双通道 RRF 融合。
   *  降级合同：embedding 未装配 / 查询向量缺失或维度不符 / store 向量面未装配 → 词法结果 + DEGRADED
   *  标注（不抛崩、不模糊放行；未命中如实零）。向量候选先按租户 (org_id,region) 等值过滤、再经与词法
   *  完全相同的作用域/状态/适用性/岗位过滤（recordsForEmbeddingRefs + narrowCandidate），绝不跨租户或
   *  跨 scope 泄漏（K-01/K-14）。同步 search() 无法 await HTTP provider：查询向量经 options.queryEmbedding
   *  预嵌入传入（异步口见 searchHybrid），缺失时如实词法 + DEGRADED。 */
  hybridAugmentFtsPage(context, options, args) {
    const hybrid = this.hybrid;
    const mode = this.hybridPgvectorAvailable() ? "hybrid-pgvector" : "hybrid-app-cosine";
    const capabilitySearchMode = mode === "hybrid-pgvector" ? "HYBRID_RRF_PGVECTOR" : "HYBRID_RRF_APP_COSINE";
    const degraded = [...hybrid.degraded];
    const lexicalFallback = (extra = []) => {
      const page = args.page;
      const discloseDetail2 = viewerSeesAuthorityDetail(options);
      const currencyUnknownIds = new Set((page.currencyUnknown ?? []).map((e) => `${e.knowledgeId}@${e.revision}`));
      const unknownApplicability = page.applicabilityUnknown ?? [];
      return {
        searchMode: "FTS5_TRIGRAM",
        items: this.withSourceRedaction(
          this.withApplicabilityUnknownFlags(
            this.withCurrencyUnknownFlags(this.withRevalidationFlags(page.items), currencyUnknownIds),
            new Set(unknownApplicability.map((e) => `${e.knowledgeId}@${e.revision}`))
          ),
          discloseDetail2
        ),
        total: page.total,
        nextOffset: page.nextOffset < page.total ? page.nextOffset : null,
        resultDigest: digest(page.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state }))),
        ranking: "topics-only",
        degraded: [...degraded, ...extra]
      };
    };
    if (hybrid.embedding === void 0) return lexicalFallback();
    if (options.queryEmbedding === void 0)
      return lexicalFallback([{ channel: "vector", reason: "QUERY_EMBEDDING_REQUIRED_SYNC" }]);
    const model = hybrid.embeddingModel;
    if (!model) return lexicalFallback([{ channel: "vector", reason: "EMBEDDING_MODEL_IDENTITY_MISSING" }]);
    if (options.queryEmbedding.length !== model.dim)
      return lexicalFallback([{ channel: "vector", reason: "QUERY_EMBEDDING_DIM_MISMATCH" }]);
    if (mode === "hybrid-pgvector" && this.store.searchChunkEmbeddingsPgvector === void 0)
      return lexicalFallback([{ channel: "vector", reason: "EMBEDDING_STORE_UNAVAILABLE" }]);
    if (mode === "hybrid-app-cosine" && this.store.loadChunkEmbeddings === void 0)
      return lexicalFallback([{ channel: "vector", reason: "EMBEDDING_STORE_UNAVAILABLE" }]);
    const filters = {
      orgId: context.orgId ?? "",
      region: context.region ?? "",
      modelId: model.modelId,
      modelVersion: model.version
    };
    const rows = mode === "hybrid-pgvector" ? this.store.searchChunkEmbeddingsPgvector(options.queryEmbedding, { ...filters, topK: HYBRID_VECTOR_TOP_K }) : this.store.loadChunkEmbeddings({ ...filters, candidateCap: hybrid.candidateCap }).map((row) => ({ ...row, score: cosineSimilarity(options.queryEmbedding, row.vector) })).filter((row) => Number.isFinite(row.score)).sort((a, b) => b.score - a.score).slice(0, HYBRID_VECTOR_TOP_K);
    const tenantRows = rows.filter((row) => row.orgId === filters.orgId && row.region === filters.region);
    const ranked = [];
    const seenVectorIds = /* @__PURE__ */ new Set();
    for (const row of tenantRows) {
      if (!row.knowledgeId || seenVectorIds.has(row.knowledgeId)) continue;
      seenVectorIds.add(row.knowledgeId);
      ranked.push({ knowledgeId: row.knowledgeId, revision: row.revision, orgId: row.orgId, region: row.region });
    }
    if (ranked.length === 0) return lexicalFallback();
    const records = this.store.recordsForEmbeddingRefs(ranked, {
      states: args.states,
      pluginId: context.pluginId,
      projectId: context.projectId,
      orgId: context.orgId,
      region: context.region
    });
    const vectorExclusions = [];
    const vectorUnknown = [];
    const vectorPending = [];
    const vectorCurrency = [];
    const vectorRoleScan = emptyRoleScan();
    const visible = [];
    let vectorRank = 0;
    for (const record of records) {
      const currentRank = vectorRank;
      vectorRank += 1;
      if (args.scenarios && record.scenarios.length && !record.scenarios.some((s) => args.scenarios.has(s))) continue;
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      const verdict = narrowCandidate(record, {
        narrowing: args.narrowing,
        authority: args.authority,
        narrowingProvenance: args.narrowingProvenance
      });
      if (!verdict.applicable) {
        vectorExclusions.push(verdict.exclusion);
        continue;
      }
      if (options.roleId !== void 0) {
        const role = roleVerdict(record, options.roleId);
        if (role.verdict === "ROLE_MISMATCH") {
          vectorRoleScan.tagged += 1;
          vectorRoleScan.mismatch += 1;
          vectorExclusions.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: "ROLE_NOT_APPLICABLE" });
          continue;
        }
        if (role.verdict === "APPLICABLE") vectorRoleScan.tagged += 1;
        else vectorRoleScan.untagged += 1;
      }
      if (verdict.status === "UNKNOWN") vectorUnknown.push(verdict.unknown);
      if (verdict.pendingFields?.length)
        vectorPending.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) vectorCurrency.push({ knowledgeId: record.knowledgeId, revision: record.revision });
      visible.push({ record, rank: currentRank });
    }
    const k = hybrid.rrfK;
    const lexicalRankById = /* @__PURE__ */ new Map();
    args.page.refs.forEach((ref, index) => {
      if (!lexicalRankById.has(ref.id)) lexicalRankById.set(ref.id, index);
    });
    const lexicalRankOf = (id) => lexicalRankById.get(id) ?? Number.MAX_SAFE_INTEGER;
    const scoreById = /* @__PURE__ */ new Map();
    for (const [id, lexicalRank] of lexicalRankById) scoreById.set(id, 1 / (k + lexicalRank + 1));
    for (const entry of visible)
      scoreById.set(entry.record.knowledgeId, (scoreById.get(entry.record.knowledgeId) ?? 0) + 1 / (k + entry.rank + 1));
    const ordered = [...scoreById.entries()].sort(
      (a, b) => b[1] - a[1] || lexicalRankOf(a[0]) - lexicalRankOf(b[0]) || a[0].localeCompare(b[0])
    );
    const lexicalTop = args.fetchLexical(args.offset, Math.max(args.page.refs.length, args.page.items.length));
    const lexicalById = new Map(lexicalTop.items.map((item) => [item.knowledgeId, item]));
    const lexicalRefById = new Map(args.page.refs.map((ref) => [ref.id, ref]));
    const vectorRecordById = new Map(visible.map((entry) => [entry.record.knowledgeId, entry.record]));
    const lexicalIds = new Set(args.page.refs.map((ref) => ref.id));
    const vectorOnlyCount = visible.filter((entry) => !lexicalIds.has(entry.record.knowledgeId)).length;
    const fusedItems = [];
    const fusedRefs = [];
    let position = 0;
    for (const [id] of ordered) {
      const lexicalRef = lexicalRefById.get(id);
      const vectorRecord = vectorRecordById.get(id);
      if (!lexicalRef && !vectorRecord) continue;
      if (lexicalRef) fusedRefs.push({ id, revision: lexicalRef.revision, digest: lexicalRef.digest, state: lexicalRef.state });
      else if (vectorRecord)
        fusedRefs.push({ id, revision: vectorRecord.revision, digest: vectorRecord.contentDigest, state: vectorRecord.state });
      const record = lexicalById.get(id) ?? vectorRecordById.get(id);
      if (record !== void 0 && position < args.limit) fusedItems.push(record);
      position += 1;
    }
    const discloseDetail = viewerSeesAuthorityDetail(options);
    const mergedExclusions = [...args.page.exclusions, ...vectorExclusions];
    const mergedUnknown = [...args.page.applicabilityUnknown ?? [], ...vectorUnknown];
    const mergedPending = [...args.page.pending ?? [], ...vectorPending];
    const mergedCurrency = [...args.page.currencyUnknown ?? [], ...vectorCurrency];
    const currencyIds = new Set(mergedCurrency.map((e) => `${e.knowledgeId}@${e.revision}`));
    const unknownIds = new Set(mergedUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
    const mergedRoleScan = emptyRoleScan();
    if (args.page.roleScan) {
      mergedRoleScan.tagged += args.page.roleScan.tagged;
      mergedRoleScan.mismatch += args.page.roleScan.mismatch;
      mergedRoleScan.untagged += args.page.roleScan.untagged;
    }
    mergedRoleScan.tagged += vectorRoleScan.tagged;
    mergedRoleScan.mismatch += vectorRoleScan.mismatch;
    mergedRoleScan.untagged += vectorRoleScan.untagged;
    if (hybrid.rerank !== void 0) degraded.push({ channel: "rerank", reason: "RERANK_SKIPPED_SYNC_PATH" });
    return {
      searchMode: capabilitySearchMode,
      items: this.withSourceRedaction(
        this.withApplicabilityUnknownFlags(
          this.withCurrencyUnknownFlags(this.withRevalidationFlags(fusedItems), currencyIds),
          unknownIds
        ),
        discloseDetail
      ),
      total: args.page.total + vectorOnlyCount,
      nextOffset: args.offset + args.limit < args.page.total + vectorOnlyCount ? args.offset + args.limit : null,
      resultDigest: digest(fusedRefs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state }))),
      ranking: "hybrid-rrf",
      hybrid: {
        enabled: true,
        mode,
        rrfK: k,
        fusion: "rrf",
        channels: { lexical: "fts-trigram", vector: mode === "hybrid-pgvector" ? "pgvector" : "app-cosine" },
        ...hybrid.embeddingModel ? { model: hybrid.embeddingModel } : {},
        rerank: hybrid.rerank !== void 0 ? "deferred-to-searchHybrid" : "not-configured",
        vectorCandidates: rows.length,
        vectorVisible: visible.length,
        vectorOnly: vectorOnlyCount
      },
      degraded,
      excludedReasons: discloseDetail ? mergedExclusions : minimalExclusions(mergedExclusions),
      ...mergedUnknown.length ? { applicabilityUnknown: discloseDetail ? mergedUnknown : minimalUnknown(mergedUnknown) } : {},
      ...discloseDetail && mergedPending.length ? { pendingEvidence: mergedPending } : {},
      ...options.roleId !== void 0 ? { roleFilter: roleFilterMeta(options.roleId, mergedRoleScan) } : {}
    };
  }
  /** Phase 1 混合检索异步口：用装配的 embedding provider 嵌入查询文本后走 search() 混合路径；
   *  装配 rerank provider 时对融合页重排。embed/rerank 不可用 → 词法 + DEGRADED（不抛崩）。 */
  async searchHybrid(context, options = {}) {
    if (this.hybrid === void 0 || this.hybrid.embedding === void 0) return this.search(context, options);
    const query = options.query ?? "";
    const outcome = await this.hybrid.embedding.embed([query]);
    if (outcome.status !== "OK" || outcome.vectors[0] === void 0) {
      const lexical = this.search(context, options);
      return {
        ...lexical,
        degraded: [
          ...lexical.degraded ?? [],
          { channel: "vector", reason: outcome.status === "DEGRADED" ? outcome.code : "EMBEDDING_PARTIAL_FAILURE" }
        ]
      };
    }
    const result = this.search(context, { ...options, queryEmbedding: outcome.vectors[0] });
    if (this.hybrid.rerank === void 0) return result;
    return this.applyHybridRerank(result, query);
  }
  async applyHybridRerank(result, query) {
    const outcome = await this.hybrid.rerank.rerank(query, result.items.map((item) => canonical(item)));
    const withoutSkipMarker = (result.degraded ?? []).filter(
      (entry) => !(entry.channel === "rerank" && entry.reason === "RERANK_SKIPPED_SYNC_PATH")
    );
    if (outcome.status !== "OK") {
      return { ...result, degraded: [...withoutSkipMarker, { channel: "rerank", reason: outcome.code }] };
    }
    const reordered = result.items.map((item, index) => ({ item, score: outcome.scores[index] })).filter((entry) => entry.score !== void 0).sort((a, b) => b.score - a.score).map((entry) => entry.item);
    return { ...result, items: reordered, degraded: withoutSkipMarker, hybrid: { ...result.hybrid ?? {}, rerank: "applied" } };
  }
  /** Phase 1 增量双写（D5）：对已导入文档的分块计算 embedding 写 knowledge_chunk_embeddings（幂等 upsert，
   *  content_sha256 同指纹跳过）。ingestDocument 是同步口，无法 await HTTP provider——双写由调用方/回填
   *  任务显式调用本方法（未自动接线，见交付说明）。文本取 context_text 优先、body 回退（contextual text）。
   *  provider/store 不可用或部分失败 → 显式 degraded 返回，绝不静默丢、不阻断词法语料。 */
  async embedDocumentChunks(input) {
    const provider = input.provider ?? this.hybrid?.embedding;
    if (provider === void 0)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_NOT_CONFIGURED", reason: "no embedding provider assembled" } };
    if (this.store.docChunksForEmbedding === void 0 || this.store.upsertChunkEmbeddings === void 0)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_STORE_UNAVAILABLE", reason: "store lacks chunk embedding surface" } };
    const model = input.provider?.identity ?? this.hybrid?.embeddingModel;
    if (!model)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_MODEL_IDENTITY_MISSING", reason: "provider identity missing" } };
    const chunks = this.store.docChunksForEmbedding(input.docPath);
    if (chunks.length === 0) return { docPath: input.docPath, written: 0, failed: 0, skipped: true };
    const outcome = await provider.embed(chunks.map((chunk) => chunk.embeddingText));
    if (outcome.status !== "OK")
      return { docPath: input.docPath, written: 0, failed: chunks.length, skipped: false, degraded: { code: outcome.code, reason: outcome.reason } };
    const entries = chunks.map((chunk, index) => ({ chunk, vector: outcome.vectors[index] })).filter((entry) => entry.vector !== void 0).filter((entry) => entry.vector.length === model.dim);
    const failed = chunks.length - entries.length;
    if (entries.length === 0)
      return { docPath: input.docPath, written: 0, failed, skipped: false, degraded: { code: "EMBEDDING_RESPONSE_INVALID", reason: "no usable vectors for this model dim" } };
    const written = this.store.upsertChunkEmbeddings(
      entries.map((entry) => ({
        chunkId: entry.chunk.chunkId,
        orgId: input.tenant?.orgId ?? "",
        region: input.tenant?.region ?? "",
        knowledgeId: "",
        revision: 0,
        modelId: model.modelId,
        dim: model.dim,
        modelVersion: model.version,
        contentSha256: createHash12("sha256").update(entry.chunk.embeddingText).digest("hex"),
        contextText: entry.chunk.contextText ?? "",
        vector: entry.vector
      }))
    );
    return {
      docPath: input.docPath,
      written: written.written,
      failed,
      skipped: false,
      ...failed > 0 ? { degraded: { code: "EMBEDDING_PARTIAL_FAILURE", reason: `${failed} chunk(s) failed` } } : {}
    };
  }
  /** Phase 1b record 级增量双写（真实数据路径）：为一条 ACTIVE 知识修订生成 embedding 并写
   *  knowledge_chunk_embeddings（org_id/region/knowledge_id/revision/model_id/dim/version/content_sha256）。
   *  chunk_id 由存储层按同键复用/新分配；检索侧 searchChunkEmbeddings* 按租户过滤后经
   *  recordsForEmbeddingRefs 以 knowledge_id/revision 映射回记录（直接命中，无需 doc 范围关联）。
   *  provider/store 缺席或修订不可见 → 显式 degraded，不写不抛；非 ACTIVE 如实 skipped（候选不入向量）。 */
  async embedKnowledgeRevision(input) {
    const provider = input.provider ?? this.hybrid?.embedding;
    const revisionFallback = input.revision ?? 0;
    if (provider === void 0)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_NOT_CONFIGURED", reason: "no embedding provider assembled" } };
    if (this.store.upsertRecordEmbeddings === void 0)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_STORE_UNAVAILABLE", reason: "store lacks record embedding surface" } };
    const model = input.provider?.identity ?? this.hybrid?.embeddingModel;
    if (!model)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: "EMBEDDING_MODEL_IDENTITY_MISSING", reason: "provider identity missing" } };
    const record = this.store.get(input.knowledgeId, input.revision, input.tenant);
    if (record === void 0 || record.knowledgeId !== input.knowledgeId)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: "KNOWLEDGE_REVISION_NOT_FOUND", reason: "revision not visible for this tenant" } };
    if (record.state !== "ACTIVE")
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 0, skipped: true };
    const text2 = canonical(record);
    const outcome = await provider.embed([text2]);
    if (outcome.status !== "OK")
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 1, skipped: false, degraded: { code: outcome.code, reason: outcome.reason } };
    const vector = outcome.vectors[0];
    if (vector === void 0 || vector.length !== model.dim)
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 1, skipped: false, degraded: { code: "EMBEDDING_RESPONSE_INVALID", reason: "vector missing or dim mismatch" } };
    const written = this.store.upsertRecordEmbeddings([{
      orgId: record.orgId ?? "",
      region: record.region ?? "",
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      modelId: model.modelId,
      dim: model.dim,
      modelVersion: model.version,
      contentSha256: createHash12("sha256").update(text2).digest("hex"),
      text: text2,
      vector
    }]);
    return { knowledgeId: record.knowledgeId, revision: record.revision, written: written.written, failed: 0, skipped: false };
  }
  /** 激活后增量双写钩子（Phase 1b）：验收/激活路径同步，provider 异步——调度式写入不阻断主流程；
   *  失败落 knowledge_events（EMBEDDING_DUAL_WRITE_DEGRADED，可显式重试 embedKnowledgeRevision），
   *  绝不静默吞（仅事件账不可用时兜底不叠加抛错）。未装配 hybrid = 无调度，行为与现状一致。 */
  pendingEmbeddingWrites = [];
  scheduleRecordEmbedding(record, tenant) {
    if (this.hybrid?.embedding === void 0) return;
    const write = this.embedKnowledgeRevision({ knowledgeId: record.knowledgeId, revision: record.revision, tenant }).then((outcome) => {
      if (outcome.degraded !== void 0 || outcome.failed > 0)
        this.store.event(record.knowledgeId, record.revision, "EMBEDDING_DUAL_WRITE_DEGRADED", {
          code: outcome.degraded?.code ?? "EMBEDDING_PARTIAL_FAILURE",
          reason: outcome.degraded?.reason ?? `${outcome.failed} failure(s)`
        });
      return outcome;
    }).catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        this.store.event(record.knowledgeId, record.revision, "EMBEDDING_DUAL_WRITE_DEGRADED", { code: "EMBEDDING_DUAL_WRITE_ERROR", reason });
      } catch {
      }
    });
    this.pendingEmbeddingWrites.push(write);
    void write.finally(() => {
      const index = this.pendingEmbeddingWrites.indexOf(write);
      if (index >= 0) this.pendingEmbeddingWrites.splice(index, 1);
    });
  }
  /** 测试/优雅停机用：等待在途双写落定（无在途立即返回）。 */
  async drainEmbeddingWrites() {
    while (this.pendingEmbeddingWrites.length > 0) await Promise.all([...this.pendingEmbeddingWrites]);
  }
  /** WP-A：只读快照经 PG 适配的同一实现（pg/snapshot-readonly：发布感知/撤回台账/可见性语义）取快照。
   *  公开给 HTTP /snapshot/resolve 复用（SQLite 文件口已退役）。 */
  readOnlySnapshot(context) {
    const store = this.store;
    return readSnapshot(store.getConnection(), context);
  }
  /** 绑定快照必须来自同一可信上下文，且摘要可由实际修订集合重新计算。 */
  boundSnapshot(context, snapshot2) {
    if (!snapshot2 || typeof snapshot2 !== "object" || !Array.isArray(snapshot2.records))
      throw new Error("KNOWLEDGE_SNAPSHOT_INVALID");
    if (!verifySnapshotDigest(snapshot2)) throw new Error("KNOWLEDGE_SNAPSHOT_INVALID");
    const bound = snapshot2.context;
    if (!bound || bound.pluginId !== context.pluginId || (bound.orgId ?? void 0) !== (context.orgId ?? void 0) || (bound.region ?? void 0) !== (context.region ?? void 0) || (bound.projectId ?? void 0) !== (context.projectId ?? void 0))
      throw new Error("KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH");
  }
  /** EL-12 D3：受信激活上下文（撤回历史 + 有效模式）服务端查询。租户只取鉴权主体（orgId 必填）；
   *  逐修订真实查询 REVOKED/SUPERSEDED/CONFLICT 历史（证据溯源只认真实审计事实，不借验证回执），
   *  经验模式走存储真实列表；条目缺失/来源不可得/租户不可证实一律抛错（fail-closed），绝不伪造空数组。
   *  G5/CR05：查询 runId 先经服务端 Run 绑定解析核实为请求主体真实授权的租户项目 Run
   *  （未接线报 ACTIVATION_CONTEXT_UNAVAILABLE，未授权报 ACTIVATION_CONTEXT_RUN_UNAUTHORIZED），
   *  不把查询串回显当授权；回执号按同修订事件/主体/run 核实后附（feedback/activation-context.ts）。
   *  G8/G9：auditEventsFor 接真实审计事实（feedback/withdrawal-audit.ts 完整分页读 knowledge_events，
   *  限定鉴权租户与真实事件，端口缺失/读不完整即 fail-closed）；不接 receiptsFor 验证回执。
   *  G9（CR05）：每请求新建端口实例——本请求内按 (id,tenant) 一次一致读取、多个修订复用同一快照，
   *  不跨请求共享缓存。 */
  learningActivationContext(input) {
    assertAuthorizedActivationRun(this.runBindingResolver, input);
    const patternList = this.store.experiencePatternList;
    return buildActivationContext({
      get: (id, revision, tenant) => this.store.get(id, revision, tenant),
      auditEventsFor: createWithdrawalAuditEventsFor(this.store),
      ...patternList !== void 0 ? { experiencePatternList: (filter) => patternList(filter) } : {}
    }, input);
  }
  /** L1/EL-09+EL-11：PC 纠错 outbox → 真实收件箱 + 纠错事实耐久落账（只有事实，effect 恒
   *  NOT_PROVEN，绝不伪造采纳/拒绝或决策回执）。事实持久层（PK PG 表，H6 域）未装配即
   *  CORRECTION_DELIVERY_UNWIRED 拒绝；服务端角色/项目/run 关联经权威 Run 登记核实。 */
  correctionFeedbackInboxDelivery(principal, delivery) {
    return deliverCorrectionInbox(
      this.correctionDeliveryPort(),
      { actorId: principal.actorId, kind: principal.kind, orgId: principal.orgId, region: principal.region },
      delivery,
      { resolveRun: this.runBindingResolver }
    );
  }
  /** L1/EL-09：显式决策证据提交（服务端 trustedRole 由 HTTP 面受信岗位来源注入，
   *  trustedRegion 取鉴权主体、trustedProjectId 取权威登记项目，绝不采信 body）；
   *  校验/幂等/同键异内容由 decision-evidence-v1 与 PG 存储层事务收口。 */
  decisionEvidenceSubmitV1(principal, input, trusted) {
    return submitExplicitDecisionEvidence(
      this.correctionDeliveryPort(),
      { actorId: principal.actorId, kind: principal.kind, orgId: principal.orgId, region: principal.region },
      input,
      { trustedRole: trusted.trustedRole, resolveRun: this.runBindingResolver }
    );
  }
  /** 存储鸭子端口：inbox 事务收账/事实落账/显式决策提交（PG 域由 H6 另接，缺能力即拒绝）。 */
  correctionDeliveryPort() {
    const store = this.store;
    if (typeof store.feedbackInboxApply !== "function") throw new Error(CORRECTION_DELIVERY_UNWIRED);
    return {
      feedbackInboxApply: (delivery, apply) => store.feedbackInboxApply(delivery, apply),
      ...typeof store.recordCorrectionFact === "function" ? { recordCorrectionFact: (fact) => store.recordCorrectionFact(fact) } : {},
      ...typeof store.verifyCorrectionFact === "function" ? { verifyCorrectionFact: (fact) => store.verifyCorrectionFact(fact) } : {},
      ...typeof store.decisionEvidenceSubmit === "function" ? { decisionEvidenceSubmit: (input, options) => store.decisionEvidenceSubmit(input, options) } : {}
    };
  }
  /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
   *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
   *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
   *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
   *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
  searchPinned(context, snapshot2, options = {}, retrieval = {}) {
    validateContext(context);
    this.boundSnapshot(context, snapshot2);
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
    const pinned = retrieval.frozenProfile !== void 0;
    const retrievalProfile = pinned ? retrieval.frozenProfile : options.profile === void 0 && context.projectId !== void 0 ? this.store.profileForRetrieval(context.projectId) : void 0;
    const profile = pinned ? retrievalProfile?.profile ?? null : options.profile ?? retrievalProfile?.profile ?? null;
    const { narrowing, provenance } = resolveNarrowing(
      profile,
      context,
      retrievalProfile ? profileBasisOf(retrievalProfile) : void 0
    );
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, profile, context.projectId);
    const today = authority.now.slice(0, 10);
    if (retrieval.asOf !== void 0) authority.now = retrieval.asOf;
    const applicabilityExcluded = [];
    const pendingEvidenceRows = [];
    const applicabilityUnknown = [];
    const currencyUnknownIds = /* @__PURE__ */ new Set();
    const matching = [];
    const excluded = [];
    for (const ref of snapshot2.records) {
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
      const latest2 = this.store.get(ref.knowledgeId);
      if (latest2 && (latest2.state === "REVOKED" || latest2.state === "CONFLICT")) {
        excluded.push({ ...ref, reason: latest2.state });
        continue;
      }
      const withdrawal = this.store.releaseWithdrawal(ref.knowledgeId, ref.revision, { orgId: context.orgId, region: context.region });
      if (withdrawal) {
        excluded.push({ ...ref, reason: "WITHDRAWN" });
        continue;
      }
      if (!states.includes(record.state)) continue;
      if (scenarios && record.scenarios.length && !record.scenarios.some((s) => scenarios.has(s))) continue;
      const effectiveAuthority = record.authority?.expiresAt && record.authority.expiresAt < today ? { ...authority, now: today } : authority;
      const verdict = narrowCandidate(record, { narrowing, authority: effectiveAuthority, narrowingProvenance: provenance });
      if (!verdict.applicable) {
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      if (options.scenarioFamilies?.length && (!record.cardMeta || !options.scenarioFamilies.includes(record.cardMeta.scenarioFamily))) continue;
      if (terms.length) {
        const text2 = canonical(record).normalize("NFKC").toLocaleLowerCase();
        if (!terms.every((term) => text2.includes(term))) continue;
      }
      if (verdict.status === "UNKNOWN") applicabilityUnknown.push(verdict.unknown);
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
      snapshot: { digest: snapshot2.snapshotDigest, total: snapshot2.records.length },
      returned,
      excluded
    };
    const applicableById = new Map(matching.map((record) => [record.knowledgeId, record]));
    const escalations = deriveAuthorityEscalations(ranked.conflicts, (knowledgeId) => applicableById.get(knowledgeId));
    const discloseDetail = viewerSeesAuthorityDetail(options);
    const applicabilityUnknownIds = new Set(applicabilityUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
    return {
      items: this.withSourceRedaction(
        this.withApplicabilityUnknownFlags(
          this.withCurrencyUnknownFlags(ordered.slice(offset, offset + limit), currencyUnknownIds),
          applicabilityUnknownIds
        ),
        discloseDetail
      ),
      total: ordered.length,
      offset,
      nextOffset: offset + limit < ordered.length ? offset + limit : null,
      resultDigest: digest(returned.map((ref) => ({ id: ref.knowledgeId, revision: ref.revision, digest: ref.contentDigest, state: ref.state }))),
      searchMode: "PINNED_SNAPSHOT",
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      // ARCH-07：未知适用性候选保留在 items 内并逐条披露（不进 excludedReasons）；agent 只给原因码。
      ...applicabilityUnknown.length ? { applicabilityUnknown: discloseDetail ? applicabilityUnknown : minimalUnknown(applicabilityUnknown) } : {},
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
      ...ordered.length === 0 ? { reason: zeroMatchReason(snapshot2.records.length, excluded.length) } : {}
    };
  }
  /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
   *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
   *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
  runBindingResolver;
  /** 可选判定：resolver 未命中时是否视为「不要求绑定」；缺省保持失败关闭。 */
  runBindingResolverRequired;
  setRunSnapshotResolver(resolver) {
    this.setRunBindingResolver(resolver);
  }
  /** D11：宿主注入按 Run 的只读登记，生产端拒绝无身份快照、缺失或不完整的登记。 */
  setRunBindingResolver(resolver, required2) {
    const production = process.env.NODE_ENV === "production";
    this.runBindingResolverRequired = resolver ? required2 : void 0;
    this.runBindingResolver = resolver ? (runId) => {
      const active = authoritativeRunBinding(resolver(runId));
      if (!active || !production) return active;
      if (!("bindId" in active) || !active.snapshotDigest) return void 0;
      try {
        runBindingIdentity(active, true);
      } catch {
        return void 0;
      }
      return active;
    } : void 0;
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
    const bind = raw;
    if (buildBind({ ...bind, declaration: bind.policy.declaration }).bindDigest !== bind.bindDigest)
      throw new Error("KNOWLEDGE_BIND_STALE");
    return bind;
  }
  /** 旧绑定按签发时间回看当时的档案；有界缓存只用于旧格式，授权与撤回仍逐次复核。 */
  legacyProfiles = /* @__PURE__ */ new Map();
  boundProfile(bind) {
    if (bind.profileBasis === null) return null;
    if (bind.profileBasis === void 0) {
      if (this.legacyProfiles.has(bind.bindDigest)) return this.legacyProfiles.get(bind.bindDigest);
      const historical = this.store.profileForRetrieval(bind.scope.projectId, bind.issuedAt) ?? null;
      const edc = resolveNarrowingContext(historical?.profile ?? null, bind.scope)?.edcFamily;
      if (bind.scope.edc && edc && edc.toLowerCase() !== bind.scope.edc.toLowerCase()) throw new Error("KNOWLEDGE_BIND_STALE");
      if (this.legacyProfiles.size >= 256) this.legacyProfiles.delete(this.legacyProfiles.keys().next().value);
      this.legacyProfiles.set(bind.bindDigest, historical);
      return historical;
    }
    const pinned = this.store.optionalSnapshot(`binding-profile:${bind.bindId}`);
    if (!pinned || pinned.revision !== bind.profileBasis.revision || pinned.status !== bind.profileBasis.status || digest(pinned) !== bind.profileBasis.profileDigest) throw new Error("KNOWLEDGE_BIND_STALE");
    return pinned;
  }
  /** 只信来源事件关联的 Run。候选的源 EDC 与卡片获准适用的族分列，不从请求或现档补写。 */
  sourceEdc(context, runId) {
    if (!this.runBindingResolver) return void 0;
    const resolved = this.runBindingResolver(runId);
    if (!resolved) {
      if (this.runBindingResolverRequired && !this.runBindingResolverRequired()) return void 0;
      throw new Error("KNOWLEDGE_RUN_BINDING_UNAVAILABLE");
    }
    this.assertContextMatches(context, resolved.context, "LEARNING_CASE_NOT_FOUND", "LEARNING_CASE_NOT_FOUND");
    if ("snapshot" in resolved) {
      this.boundSnapshot(resolved.context, resolved.snapshot);
      return resolved.context.edc;
    }
    const bind = this.resolveBinding(resolved.bindId);
    if (!bind || resolved.bindDigest !== void 0 && bind.bindDigest !== resolved.bindDigest || resolved.bindingEpoch !== void 0 && bind.bindingEpoch !== resolved.bindingEpoch || resolved.snapshotDigest !== void 0 && bind.snapshot.snapshotDigest !== resolved.snapshotDigest)
      throw new Error("KNOWLEDGE_BIND_STALE");
    this.assertContextMatches(context, bind.scope, "LEARNING_CASE_NOT_FOUND", "LEARNING_CASE_NOT_FOUND");
    return bind.profileBasis ? bind.profileBasis.edcFamily ?? void 0 : bind.scope.edc;
  }
  /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
  computeBindExcluded(context, releaseId) {
    const release = this.store.releaseGet(releaseId);
    if (!release) return [];
    const out = [];
    const tenant = { orgId: context.orgId, region: context.region };
    for (const entry of release.entries) {
      if (this.store.releaseWithdrawal(entry.knowledgeId, entry.revision, tenant)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "WITHDRAWN" });
        continue;
      }
      const record = this.store.get(entry.knowledgeId, entry.revision, tenant) ?? (context.orgId !== void 0 || context.region !== void 0 ? this.store.get(entry.knowledgeId, entry.revision) : void 0);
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
    const merged = {
      ...options,
      ...resolved.role !== void 0 && typeof resolved.role.roleId === "string" && resolved.role.roleId.trim() !== "" ? { roleId: resolved.role.roleId } : {}
    };
    const result = this.searchPinned(
      bound,
      resolved.snapshot,
      merged,
      { inputManifest: resolved.inputManifest, frozenProfile: null }
    );
    this.recordRetrievalUsageFacts(runId, result, options);
    this.recordRetrievalCall(runId, options, result, { snapshotDigest: resolved.snapshot.snapshotDigest }, bound);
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
  /** R-01 readPinnedByBind：派发预取专用——控制面持有派发时已核验的绑定引用（bindId/摘要素），
   *  在 Run↔知识关联登记（worker 侧落库）完成前即可读固定快照；解析、scope 逐字校验、
   *  过期/漂移拒绝、消费闸与用量入账与 readPinned 共用 readResolvedPinned，绝不放大集合；
   *  bindId 无 active 按 KNOWLEDGE_BIND_NOT_FOUND 掩蔽（同 getBinding）。 */
  readPinnedByBind(context, input, options = {}) {
    validateContext(context);
    identifier(input.runId);
    if (input.pluginId !== void 0 && input.pluginId !== context.pluginId) {
      throw new Error("KNOWLEDGE_BIND_PLUGIN_MISMATCH");
    }
    if (typeof input.bindId !== "string" || !input.bindId) throw new Error("KNOWLEDGE_BIND_NOT_FOUND");
    const bind = this.resolveBinding(input.bindId);
    if (!bind) throw new Error("KNOWLEDGE_BIND_NOT_FOUND");
    const resolved = {
      bindId: input.bindId,
      ...input.bindDigest !== void 0 ? { bindDigest: input.bindDigest } : {},
      ...input.bindingEpoch !== void 0 ? { bindingEpoch: input.bindingEpoch } : {},
      ...input.snapshotDigest !== void 0 ? { snapshotDigest: input.snapshotDigest } : {},
      context: scopeToContext(bind.scope)
    };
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
      ...options.budget !== void 0 ? { budget: options.budget } : {},
      // EL-08：绑定快照按随单受信岗位收窄。roleId 只来自绑定解析结果 resolved.role
      // （部署/中心随单投递的可信来源），绝不取请求体自报值；HTTP 面不映射 body roleId。
      // 绑定未声明岗位时不收窄，searchPinned 的 role 维度按既有口径如实降级标注。
      ...resolved.role !== void 0 && typeof resolved.role.roleId === "string" && resolved.role.roleId.trim() !== "" ? { roleId: resolved.role.roleId } : {}
    };
    if (!("snapshot" in resolved)) {
      const bind = this.resolveBinding(resolved.bindId);
      if (!bind) throw new Error("KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED");
      const boundContext = scopeToContext(bind.scope);
      this.assertContextMatches(resolved.context, boundContext, "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH", "KNOWLEDGE_BIND_PLUGIN_MISMATCH");
      this.assertContextMatches(context, boundContext, "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH", "KNOWLEDGE_BIND_PLUGIN_MISMATCH");
      for (const field of ["scenario", "edc", "locale"]) {
        if ((resolved.bindingEpoch !== void 0 || resolved.context[field] !== void 0) && resolved.context[field] !== boundContext[field]) throw new Error("KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH");
      }
      if (!Number.isFinite(Date.parse(bind.validUntil)) || isExpired(bind)) throw new Error("KNOWLEDGE_BIND_EXPIRED");
      if (resolved.snapshotDigest !== void 0 && resolved.snapshotDigest !== bind.snapshot.snapshotDigest) {
        throw new Error("KNOWLEDGE_BIND_STALE");
      }
      if (resolved.bindDigest !== void 0 && resolved.bindDigest !== bind.bindDigest) {
        throw new Error("KNOWLEDGE_BIND_STALE");
      }
      if (resolved.bindingEpoch !== void 0 && resolved.bindingEpoch !== bind.bindingEpoch) throw new Error("KNOWLEDGE_BIND_STALE");
      const snapshot2 = {
        context: boundContext,
        records: bind.snapshot.records,
        snapshotDigest: bind.snapshot.snapshotDigest
      };
      const result2 = this.searchPinned(
        boundContext,
        snapshot2,
        merged,
        { inputManifest: resolved.inputManifest, frozenProfile: this.boundProfile(bind), asOf: bind.issuedAt }
      );
      const guarded2 = this.applyConsumptionGuard(boundContext, input, result2, context);
      this.recordRetrievalUsageFacts(input.runId, guarded2, options);
      this.recordRetrievalCall(input.runId, merged, guarded2, {
        bindId: bind.bindId,
        snapshotDigest: bind.snapshot.snapshotDigest
      }, boundContext);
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
      { inputManifest: resolved.inputManifest, frozenProfile: null }
    );
    const guarded = this.applyConsumptionGuard(bound, input, result, context);
    this.recordRetrievalUsageFacts(input.runId, guarded, options);
    this.recordRetrievalCall(input.runId, merged, guarded, { snapshotDigest: resolved.snapshot.snapshotDigest }, bound);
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
    const denied2 = new Set(guarded.denied.map((entry) => `${entry.knowledgeId}@${entry.revision}`));
    return {
      ...result,
      items: result.items.filter((record) => !denied2.has(`${record.knowledgeId}@${record.revision}`)),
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
      const resolvedSnapshot = input.declaration === "declared-none" ? { context, records: [], total: 0, snapshotDigest: digest({ context, records: [] }) } : this.readOnlySnapshot(context);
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
      const profile = this.store.profileForRetrieval(input.projectId);
      const edcFamily = resolveNarrowingContext(profile?.profile ?? null, context)?.edcFamily ?? null;
      if (input.edc && edcFamily && input.edc.toLowerCase() !== edcFamily.toLowerCase())
        throw new Error("KNOWLEDGE_BIND_SCOPE_MISMATCH");
      const bind = buildBind({
        bindId: randomUUID15(),
        profileBasis: profile ? {
          revision: profile.revision,
          status: profile.status,
          profileDigest: digest(profile),
          edcFamily
        } : null,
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
      if (requestKey !== void 0) {
        try {
          this.store.saveSnapshot(requestKey, { contentDigest: contentDigest2, bindId: bind.bindId });
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "KNOWLEDGE_SNAPSHOT_IMMUTABLE") throw error;
        }
        const committed = this.store.optionalSnapshot(requestKey);
        const entry = committed !== null && typeof committed === "object" && "bindId" in committed ? committed : void 0;
        if (entry === void 0 || typeof entry.bindId !== "string") throw new Error("KNOWLEDGE_BIND_STALE");
        if (entry.contentDigest !== contentDigest2) throw new Error("KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT");
        if (entry.bindId !== bind.bindId) {
          const existing = this.resolveBinding(entry.bindId);
          if (!existing) throw new Error("KNOWLEDGE_BIND_STALE");
          return { ...existing, duplicate: true };
        }
      }
      if (profile) this.store.saveSnapshot(`binding-profile:${bind.bindId}`, profile);
      this.store.saveSnapshot(`binding:${bind.bindId}`, bind);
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
      if (this.store.releaseWithdrawal(ref.knowledgeId, ref.revision, { orgId: bind.scope.orgId, region: bind.scope.region })) {
        affected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
      }
    }
    if (affected.length) return { valid: false, reason: "WITHDRAWN_ENTRIES", affected };
    const current = this.store.releasePointer(bind.scope.pluginId, { orgId: bind.scope.orgId, region: bind.scope.region });
    return { valid: true, bindingEpoch: bind.bindingEpoch, currentReleaseVersion: current?.version ?? 0 };
  }
  /** M1-03：记录答案最终引用了哪些实际返回的修订。引用必须来自同一快照，未引用不冒称采纳。 */
  cite(context, runId, snapshot2, refs, citedBy, trustedRoleId) {
    validateContext(context);
    identifier(runId);
    this.boundSnapshot(context, snapshot2);
    const actor = citedBy ?? `plugin:${context.pluginId}`;
    identifier(actor);
    if (trustedRoleId !== void 0) identifier(trustedRoleId);
    if (!Array.isArray(refs) || refs.length > 256) throw new Error("KNOWLEDGE_CITATION_INVALID");
    const byKey = new Map(snapshot2.records.map((ref) => [`${ref.knowledgeId}@${ref.revision}`, ref]));
    const recorded = [];
    const existing = [];
    const rejected = [];
    const accepted = [];
    for (const ref of refs) {
      if (!ref || typeof ref.knowledgeId !== "string" || !Number.isSafeInteger(ref.revision) || ref.revision < 1 || ref.contentDigest !== void 0 && typeof ref.contentDigest !== "string")
        throw new Error("KNOWLEDGE_CITATION_INVALID");
      identifier(ref.knowledgeId);
      const bound = byKey.get(`${ref.knowledgeId}@${ref.revision}`);
      if (!bound || ref.contentDigest !== void 0 && ref.contentDigest !== bound.contentDigest) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: bound ? "DIGEST_MISMATCH" : "NOT_IN_SNAPSHOT" });
      } else accepted.push(bound);
    }
    if (rejected.length) {
      for (const { knowledgeId, revision } of accepted) rejected.push({ knowledgeId, revision, reason: "BATCH_REJECTED" });
      return { recorded, existing, rejected };
    }
    const tenant = { orgId: context.orgId ?? "default", region: context.region ?? "default" };
    const ordered = accepted.map((bound, index) => ({ bound, index })).sort((a, b) => a.bound.knowledgeId < b.bound.knowledgeId ? -1 : a.bound.knowledgeId > b.bound.knowledgeId ? 1 : a.bound.revision - b.bound.revision);
    return this.store.transaction(() => {
      const created = /* @__PURE__ */ new Set();
      for (const { bound, index } of ordered) {
        const { knowledgeId, revision, contentDigest: contentDigest2 } = bound;
        const receipt = {
          runId,
          snapshotDigest: snapshot2.snapshotDigest,
          knowledgeId,
          revision,
          contentDigest: contentDigest2,
          citedBy: actor,
          citedAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        const inserted = this.store.recordCitation(receipt, tenant) === "new";
        const source = inserted ? receipt : this.store.citationsForRun(runId, tenant).find((row) => row.knowledgeId === knowledgeId && row.revision === revision && row.contentDigest === contentDigest2 && row.snapshotDigest === snapshot2.snapshotDigest);
        if (!source || !Number.isFinite(Date.parse(source.citedAt))) throw new Error("KNOWLEDGE_CITATION_RECEIPT_MISMATCH");
        const roleKey = "citation-role:" + digest({ tenant, source });
        if (inserted && trustedRoleId !== void 0) this.store.saveSnapshot(roleKey, { roleId: trustedRoleId });
        const original = inserted ? void 0 : this.store.optionalSnapshot(roleKey);
        const roleId = inserted ? trustedRoleId ?? source.citedBy : original === void 0 ? source.citedBy : original && typeof original === "object" && "roleId" in original ? original.roleId : null;
        if (typeof roleId !== "string" || trustedRoleId !== void 0 && (trustedRoleId !== roleId || source.citedBy !== actor))
          throw new Error("KNOWLEDGE_CITATION_RECEIPT_MISMATCH");
        identifier(roleId);
        const evidenceRef = `citation:${runId}:${knowledgeId}@${revision}`;
        const written = this.recordUsageFact({
          kind: "CITED",
          runId,
          roleId,
          knowledge: { knowledgeId, revision },
          observedAt: source.citedAt,
          evidenceRef
        });
        if (!written && !this.store.usageFactsFor(runId).some((fact) => fact.kind === "CITED" && fact.roleId === roleId && fact.knowledge?.knowledgeId === knowledgeId && fact.knowledge.revision === revision && fact.observation.observed && fact.observation.evidenceRef === evidenceRef))
          throw new Error("KNOWLEDGE_CITATION_USAGE_MISMATCH");
        if (inserted) created.add(index);
      }
      accepted.forEach((bound, index) => (created.has(index) ? recorded : existing).push(bound));
      return { recorded, existing, rejected };
    });
  }
  citations(context, runId) {
    validateContext(context);
    identifier(runId);
    return this.store.citationsForRun(runId, { orgId: context.orgId ?? "default", region: context.region ?? "default" });
  }
  /** 按引用、修订、回执三者相同的内容摘要披露验证范围。最近尝试与有效通过证据分列。 */
  runCitationFacts(runId, principal = {}) {
    identifier(runId);
    const now = Date.now();
    const tenant = { orgId: principal.orgId ?? "default", region: principal.region ?? "default" };
    return runCitationFactsOf(this.store.citationsForRun(runId, tenant), (knowledgeId, revision, contentDigest2) => {
      const namespace = { orgId: principal.orgId ?? "", region: principal.region ?? "" };
      const record = this.store.get(knowledgeId, revision, namespace);
      if (!record || record.contentDigest !== contentDigest2) return void 0;
      return {
        cardMeta: record.cardMeta ?? null,
        ...validationFacts(this.store.validationsFor(knowledgeId, revision, namespace).filter((row) => belongsToRevision(row, record)), contentDigest2, now)
      };
    });
  }
  /** 控制面只读供数：覆盖矩阵事实——全部 ACTIVE/CANDIDATE 记录（精简行查询，不受 500 条上限
   *  截断）按卡元数据展开；租户两行规则按可信主体收窄（带归属的记录必须一致，NULL 旧行保持可见）。 */
  coverageFacts(principal, filter = {}) {
    const tenant = this.principalTenant(principal);
    const namespace = tenant.orgId !== void 0 || tenant.region !== void 0 ? { orgId: tenant.orgId ?? "", region: tenant.region ?? "" } : void 0;
    const wanted = filter.pluginIds !== void 0 && filter.pluginIds.length > 0 ? new Set(filter.pluginIds) : void 0;
    const rows = this.store.listStatesLean(["ACTIVE", "CANDIDATE"], tenant).filter((row) => wanted === void 0 || wanted.has(row.pluginId)).map((row) => ({
      ...row,
      state: row.state,
      cardMeta: row.cardMeta ?? null
    }));
    return coverageFactsOf(rows, (record) => {
      const validators = /* @__PURE__ */ new Set();
      for (const receipt of this.store.receiptsFor(record.knowledgeId, record.revision, namespace)) {
        const validatorId = this.store.validationRequest(receipt.requestId)?.validatorId;
        if (validatorId !== void 0) validators.add(validatorId);
      }
      return [...validators];
    });
  }
  /** 控制面只读供数：项目档案（检索口径：最新 confirmed 优先，无则最新 draft 并如实记状态）。
   *  K-06：仅 operator/service 治理主体可读；同进程受信适配器以固定服务身份调用（access.ts 同口径）。 */
  projectProfile(principal, projectId) {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    identifier(principal.actorId);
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
    return preferencesGetMine(this.legacyStore, principal, options);
  }
  /** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
   *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
  preferencesSetMine(principal, input) {
    return preferencesSetMine(this.legacyStore, principal, input);
  }
  preferencesPauseMine(principal, key, pluginId) {
    return preferencesPauseMine(this.legacyStore, principal, key, pluginId);
  }
  /** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
  preferencesDeleteMine(principal, key, pluginId) {
    return preferencesDeleteMine(this.legacyStore, principal, key, pluginId);
  }
  /** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
   *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
  preferencesForRunBinding(principal, pluginId) {
    return preferencesForRunBinding(this.legacyStore, principal, pluginId);
  }
  // ================= L2 私人方法草稿：私有记录，不当作事实或组织标准 =================
  personalDraftCreate(principal, input) {
    return personalDraftCreate(this.legacyStore, principal, input);
  }
  personalDraftsListMine(principal) {
    return personalDraftsListMine(this.legacyStore, principal);
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return personalDraftUpdateMine(this.legacyStore, principal, draftId, expectedRevision, patch);
  }
  personalDraftDeleteMine(principal, draftId) {
    return personalDraftDeleteMine(this.legacyStore, principal, draftId);
  }
  // ================= L3 学习个案与提案（§5 learning.proposeFromCase 行为合同） =================
  /** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。 */
  learningCaseOpen(context, input) {
    if (input.sourceEvent?.semantics?.clinical !== void 0) this.ensureLearningEnabled(context);
    return learningCaseOpen(this.legacyStore, context, input);
  }
  /** 仅供可信宿主在认证、逐项目授权后调用。orgId 取固定主体，不接受工具或请求体声明。
   *  同一连接内完成租户设置和同步操作。嵌套调用禁止切换租户，事务结束由 PG 清除本地值。 */
  runInLearningTenant(orgId, action2) {
    identifier(orgId);
    if (typeof action2 !== "function" || utilTypes.isAsyncFunction(action2))
      throw new Error("KNOWLEDGE_LEARNING_SYNC_REQUIRED");
    const conn = this.store.getConnection?.();
    if (!conn || conn.instanceOrgId !== void 0 && conn.instanceOrgId !== orgId)
      throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    return conn.transaction(() => {
      const [scope] = conn.query("SELECT current_setting('app.org_id', true) AS org_id");
      if (!scope || scope.org_id !== null && scope.org_id !== "" && scope.org_id !== orgId)
        throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
      const [bound] = conn.query("SELECT set_config('app.org_id', ?, true) AS org_id", [orgId]);
      if (bound?.org_id !== orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
      const result = action2();
      if (utilTypes.isPromise(result)) {
        void result.catch(() => void 0);
        throw new Error("KNOWLEDGE_LEARNING_SYNC_REQUIRED");
      }
      if (typeof result?.then === "function")
        throw new Error("KNOWLEDGE_LEARNING_SYNC_REQUIRED");
      return result;
    });
  }
  /** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。
   *  options.caseId 给出时按主键精确取单条（scope 精确匹配、status 叠加），不可见或不存在返回 []。 */
  learningCases(context, options = {}) {
    return learningCases(this.legacyStore, context, options);
  }
  /** 按开案运行读回学习个案（event_id 前缀 learning-fresh:<runId>:），可按状态收窄。 */
  learningCasesByRun(context, runId, options) {
    validateContext(context);
    if (typeof runId !== "string" || !runId.trim()) throw new Error("LEARNING_RUN_ID_INVALID");
    return this.legacyStore.learningCasesByRun(
      { orgId: context.orgId, region: context.region },
      context.pluginId,
      runId,
      {
        ...context.projectId !== void 0 ? { projectId: context.projectId } : {},
        ...options?.status !== void 0 ? { status: options.status } : {}
      }
    );
  }
  /** 后端只读归纳。先授权整批项目，再查台账。保留未入选个案的血缘以隔离同族留出集。
   *  只使用当前仍有效、未撤回且与独立复核证据一致的源修订。仅开放可信宿主及独立凭据服务路由，不向模型工具面开放。 */
  clinicalPatterns(principal, input, resolveGrant) {
    if (principal?.kind !== "operator" || !principal.orgId || !principal.region || !Array.isArray(principal.pluginIds) || !principal.pluginIds.includes(input?.pluginId) || typeof resolveGrant !== "function") throw new Error("CLINICAL_PATTERN_FORBIDDEN");
    const { orgId, region, actorId } = principal;
    const { pluginId, cases } = input;
    const context = { orgId, region, pluginId };
    identifier(actorId);
    validateContext(context);
    if (!Array.isArray(cases) || !cases.length || cases.length > 200 || Object.keys(input).some((key) => key !== "pluginId" && key !== "cases"))
      throw new Error("CLINICAL_PATTERN_INPUT_INVALID");
    const grants = Array.from(cases, (ref) => {
      if (!ref || typeof ref !== "object" || Object.keys(ref).some((k) => k !== "projectId" && k !== "caseId"))
        throw new Error("CLINICAL_PATTERN_INPUT_INVALID");
      const { projectId, caseId } = ref;
      identifier(projectId);
      identifier(caseId);
      const grant = resolveGrant(Object.freeze({ ...context, actorId, projectId, caseId }));
      if (grant?.authorized !== true) throw new Error("CLINICAL_PATTERN_FORBIDDEN");
      return { projectId, caseId, grant };
    });
    return this.store.transaction(() => {
      this.ensureLearningEnabled(context);
      this.assertRegionWatermarkOpen(context);
      const proofs = /* @__PURE__ */ new Map();
      const records = grants.map(({ projectId, caseId, grant }) => {
        const record = { ...this.learningCaseVisible({ ...context, projectId }, caseId) };
        if (record.caseId !== caseId) throw new Error("LEARNING_CASE_NOT_FOUND");
        const { use, familyId, original, review } = grant;
        const base = { authorized: true, familyId, caseId, use, original };
        proofs.set(record, { ...base, independent: false, state: "INACTIVE" });
        const { proposal, sourceEvent } = record;
        if (use !== "LEARNING" || original !== true || review?.independent !== true || record.status !== "PROPOSED" || !sourceEvent.semantics?.clinical || !proposal) return record;
        const { knowledgeId, revision, proposedBy } = proposal;
        identifier(review.reviewerId);
        identifier(knowledgeId);
        if (review.reviewerId === proposedBy || review.caseId !== caseId || proposal.sourceCaseId !== caseId || review.knowledgeId !== knowledgeId || !Number.isSafeInteger(revision) || revision < 1 || review.revision !== revision || review.sourceDigest !== digest(sourceEvent))
          throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
        const item = this.store.get(knowledgeId, revision, context);
        if (!item || item.state !== "ACTIVE" || item.derivedFrom !== void 0) return record;
        if (item.knowledgeId !== knowledgeId || item.revision !== revision || item.scope !== "plugin" || item.pluginId !== pluginId || item.orgId !== orgId || item.region !== region || item.projectId !== void 0 || item.contentDigest !== review.contentDigest || !/^[a-f0-9]{64}$/.test(item.contentDigest) || item.eventRef && (item.eventRef.runId !== sourceEvent.runId || item.eventRef.kind !== sourceEvent.kind || item.eventRef.inputDigest !== sourceEvent.inputDigest))
          throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
        const latest2 = this.store.get(knowledgeId, void 0, context);
        if (latest2?.state === "ACTIVE" && latest2.revision === revision && latest2.contentDigest === item.contentDigest && !this.store.releaseWithdrawal(knowledgeId, revision, { orgId: context.orgId, region: context.region })) {
          if (!hasClinicalReview(this.legacyStore, item, record, review.reviewerId))
            throw new Error("CLINICAL_PATTERN_EVIDENCE_MISMATCH");
          proofs.set(record, {
            ...base,
            knowledgeId,
            revision,
            independent: true,
            state: "ACTIVE",
            reviewerId: review.reviewerId,
            contentDigest: item.contentDigest,
            mapping: review.mapping
          });
        }
        return record;
      });
      return summarizeClinicalPatterns(records, (record) => proofs.get(record));
    });
  }
  /** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
  learningCaseDispose(context, caseId, disposition, reason, principal, expectedUpdatedAt) {
    return learningCaseDispose(this.legacyStore, context, caseId, disposition, reason, principal, expectedUpdatedAt);
  }
  learningCaseVisible(context, caseId) {
    return learningCaseVisible(this.legacyStore, context, caseId);
  }
  /** 从个案提出公共候选：去项目化**新建**记录，不原地改可见性；拒绝直接 ACTIVE、拒绝携带项目身份。
   *  幂等：同幂等键同内容返回原 candidateRef；同键不同内容返回冲突（不用最后写入覆盖）。
   *  eventRef 用个案来源事件的真实 runId 与摘要（KA12），候选仍是 CANDIDATE，激活仍走 claims/coverage。 */
  proposeFromCase(context, principal, input) {
    return proposeFromCase(this.legacyStore, (context2, draft) => this.capture(context2, draft), context, principal, input);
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
    const sha2563 = createHash12("sha256").update(asset).digest("hex");
    if (input.sha256 !== void 0 && input.sha256 !== sha2563) throw new Error("TEMPLATE_DIGEST_MISMATCH");
    for (const field of ["sourceProject", "note"]) {
      const value = input[field];
      if (value !== void 0 && (typeof value !== "string" || value.length > 200)) throw new Error("TEMPLATE_META_INVALID");
    }
    const tenant = { orgId: principal.orgId, region: principal.region };
    const result = this.store.templateInsert({
      pluginId: input.pluginId,
      orgId: tenant.orgId ?? "",
      region: tenant.region ?? "",
      sha256: sha2563,
      asset,
      ...input.sourceProject !== void 0 ? { sourceProject: input.sourceProject } : {},
      ...input.note !== void 0 ? { note: input.note } : {},
      registeredBy: principal.actorId,
      registeredAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const resolved = this.store.templateResolveLatest(tenant, input.pluginId);
    return {
      version: result.version,
      sha256: sha2563,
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
  /** 按已注册内容摘要查单版本（只读）：操作者/服务主体；未命中返回 null。 */
  templateBySha(principal, input) {
    if (!["operator", "service"].includes(principal.kind ?? "")) {
      throw new Error("TEMPLATE_FORBIDDEN: \u6A21\u677F\u6309\u6458\u8981\u8BFB\u53D6\u4EC5\u9650\u64CD\u4F5C\u8005\u6216\u670D\u52A1\u4E3B\u4F53");
    }
    identifier(principal.actorId);
    if (!input || typeof input.pluginId !== "string" || !input.pluginId.trim()) throw new Error("TEMPLATE_PLUGIN_ID_REQUIRED");
    if (typeof input.sha256 !== "string" || !input.sha256.trim()) throw new Error("KNOWLEDGE_ID_INVALID");
    const tenant = {
      orgId: principal.orgId ?? this.templateTenant?.orgId ?? "",
      region: principal.region ?? this.templateTenant?.region ?? ""
    };
    const record = this.store.templateByDigest(tenant, input.pluginId, input.sha256);
    if (!record) return null;
    const pinnedVersion = this.store.templateList(tenant, input.pluginId).find((entry) => entry.pinned)?.version ?? null;
    return {
      pluginId: record.pluginId,
      version: record.version,
      sha256: record.sha256,
      ...record.sourceProject !== void 0 ? { sourceProject: record.sourceProject } : {},
      pinnedVersion,
      registeredAt: record.registeredAt,
      ...input.includeAsset === true ? { assetBase64: record.asset.toString("base64") } : {}
    };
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
    return publishRelease(this.legacyStore, principal, input, effective, this.enforceReleasePolicy);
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
    return withdrawRelease(this.legacyStore, principal, releaseId, reason, code);
  }
  /** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
  rollbackRelease(principal, input) {
    return rollbackRelease(this.legacyStore, principal, input);
  }
  releasesList(principal, input) {
    return releasesList2(this.legacyStore, principal, input);
  }
  releasePointerInfo(principal, pluginId) {
    return releasePointerInfo(this.legacyStore, principal, pluginId);
  }
  /** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
  getRelease(principal, releaseId) {
    return getRelease(this.legacyStore, principal, releaseId);
  }
  clinicalReviewAuthority;
  /** 仅由受信宿主装配，绝不由模型、请求体或客户端传入。 */
  setClinicalReviewAuthority(authority) {
    this.clinicalReviewAuthority = authority;
  }
  /** H03-04 审核面：候选只读清单（CANDIDATE/ACTIVE，租户可见范围内）。 */
  reviewCandidates(principal, context, options = {}, scope) {
    if (principal.kind !== "operator" || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    return reviewCandidates(this.legacyStore, context, principal, options, this.clinicalReviewAuthority, scope);
  }
  /** H03-04 审核面：操作者验收命令（证据闸 + 单事务激活；模型无 Principal 可传，不能自批）。 */
  acceptReviewCandidate(principal, context, candidateId, expectedRevision, scope) {
    if (principal.kind !== "operator" || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    const accepted = acceptReviewCandidate(this.legacyStore, context, principal, candidateId, expectedRevision, this.clinicalReviewAuthority, scope);
    if (accepted && typeof accepted.candidateId === "string" && typeof accepted.revision === "number")
      this.scheduleRecordEmbedding(
        { knowledgeId: accepted.candidateId, revision: accepted.revision },
        { orgId: context.orgId, region: context.region }
      );
    return accepted;
  }
  /** H03-04 审核面：操作者候选状态处置（CANDIDATE→CONFLICT/REVOKED/SUPERSEDED；Phase 0 补口：
   *  误激活 ACTIVE→同组终态，单事务 CAS + 审计事件带 previousState）。 */
  setReviewCandidateState(principal, context, candidateId, expectedRevision, state, reason, code, scope) {
    if (principal.kind !== "operator" || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    return setCandidateState(
      this.legacyStore,
      context,
      principal,
      candidateId,
      expectedRevision,
      state,
      reason,
      code,
      this.clinicalReviewAuthority,
      scope
    );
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
    return drainValidationTasks(this.legacyStore, this.validationDeps(), options);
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
  /** 只供已核准项目及修订的审核口使用。普通验证镜头没有正文读取能力。 */
  readReviewCandidate(principal, input, scope) {
    return readReviewDetail(this.legacyStore, principal, input, this.lensViewerResolver, this.clinicalReviewAuthority, scope);
  }
  /** KNW-10：验证镜头读取——获本案授权的验证角色经专门镜头读取候选修订并留据；生产检索不受影响。 */
  readCandidate(principal, input) {
    const store = this.store;
    const tenant = process.env.NODE_ENV === "production" ? { orgId: principal.orgId, region: principal.region } : void 0;
    return readCandidate(
      {
        get: (id, revision) => store.get(id, revision, tenant),
        event: (id, revision, operation, details) => store.event(id, revision, operation, details, tenant),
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
    return validate(this.legacyStore, this.validationDeps(), context, id, revision, validatorId, principal);
  }
  /** KA13：为已安装套件签发跨进程验证请求；候选与套件摘要都从 store 读取，不接受模型自报。 */
  createValidationRequestFor(context, id, revision, validatorId, actor, executionEpoch = 1) {
    return createValidationRequestFor(this.legacyStore, this.validationDeps(), context, id, revision, validatorId, actor, executionEpoch);
  }
  validateWithReceipt(context, id, revision, request, receipt, allowedExecutors) {
    return validateWithReceipt(this.legacyStore, this.validationDeps(), context, id, revision, request, receipt, allowedExecutors);
  }
  /** V-01 issueValidationRequest：中心签发请求并附一次性回执权限。 */
  issueValidationRequest(principal, input) {
    return issueValidationRequest(this.legacyStore, this.validationDeps(), principal, input);
  }
  /** V-02 applyValidationReceipt：一次性回执核验 + 事务内 CAS 激活。 */
  applyValidationReceipt(principal, input) {
    return applyValidationReceipt(this.legacyStore, this.validationDeps(), principal, input);
  }
  /** V-03 queryValidationOutcome：只增不改的结局投影（ANALYSED/NO_OUTPUT/CANDIDATE/RETRY）。 */
  queryValidationOutcome(principal, input) {
    return queryValidationOutcome(this.legacyStore, this.validationDeps(), principal, input);
  }
  /** Learning/validation event feed for one knowledge id; visibility is enforced before any row loads. */
  events(context, knowledgeId, offset = 0, limit = 50) {
    validateContext(context);
    identifier(knowledgeId);
    const record = this.get(context, knowledgeId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("KNOWLEDGE_PAGE_INVALID");
    const items = this.store.recentEvents(knowledgeId, offset, limit, { orgId: record.orgId ?? "default", region: record.region ?? "default" });
    return { items, total: this.store.countEvents(knowledgeId), offset };
  }
  /** KA14：检查运行快照所绑定的知识引用是否已被撤回/冲突/替代，便于工作台如实提示重新评估。
   *  不修改快照、不改写历史；运行事实仍由控制面拥有。 */
  checkSnapshotImpact(context, snapshot2) {
    validateContext(context);
    const affected = [];
    let unchanged = 0;
    for (const ref of snapshot2.records ?? []) {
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
      factId: randomUUID15(),
      kind: input.kind,
      runId: input.runId,
      roleId: input.roleId,
      ...input.knowledge !== void 0 ? { knowledge: input.knowledge } : {},
      ...input.artifact !== void 0 ? { artifact: input.artifact } : {},
      ...input.scope !== void 0 ? { scope: input.scope } : {},
      observation
    });
    if (!fact) throw new Error("USAGE_FACT_INVALID");
    return this.store.usageFactRecord(fact);
  }
  /** KNW-23：一次检索调用的账（query/filters、绑定、命中与装入清单）。
   *  只记标识与选项：知识正文不落账；未声明的维度留空，不按默认值补齐。 */
  recordRetrievalCall(runId, options, result, meta, tenant) {
    this.store.retrievalCallRecord(
      buildRetrievalCall({
        callId: randomUUID15(),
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
      }),
      tenant
    );
  }
  /** KNW-23：按 Run 读回检索调用账（只读）。tenant 给出时按租户命名空间精确过滤（K-07）。 */
  retrievalCalls(runId, tenant) {
    identifier(runId);
    return this.store.retrievalCallsFor(runId, tenant);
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
    const result = recordFeedback(this.legacyStore, this.feedbackDeps(), context, principal, input);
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
    return feedback(this.legacyStore, this.feedbackDeps(), context, knowledgeId, options);
  }
  // ── L01-B/C 收口：再验证请求（治理动作） + 运行使用聚合（跨服务读取的显式通道） ─────────
  /** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
  requestRevalidation(context, principal, input) {
    return requestRevalidation(this.legacyStore, this.feedbackDeps(), context, principal, input);
  }
  /** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
  revalidationRequests(context, options = {}) {
    return revalidationRequests(this.legacyStore, this.feedbackDeps(), context, options);
  }
  /** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
  resolveRevalidation(context, requestId, principal) {
    resolveRevalidation(this.legacyStore, this.feedbackDeps(), context, requestId, principal);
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
    const latest2 = /* @__PURE__ */ new Map();
    for (const record of records) if (!latest2.has(record.knowledgeId)) latest2.set(record.knowledgeId, record);
    const totalsFeedback = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
    const totalsUsage = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
    let receipts = 0;
    let activated = 0;
    const items = [...latest2.values()].map((record) => {
      const namespace = { orgId: record.orgId ?? "", region: record.region ?? "" };
      const feedback2 = this.store.feedbackCounts(record.knowledgeId, record.revision, namespace);
      const applied2 = this.store.receiptsFor(record.knowledgeId, record.revision, namespace);
      const targetActivated = applied2.filter((receipt) => receipt.outcome === "ACTIVATED").length;
      for (const kind of ["RETRIEVED", "USED", "VALIDATED", "CORRECTED"]) totalsFeedback[kind] += feedback2[kind];
      receipts += applied2.length;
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
          receipts: applied2.length,
          activated: targetActivated,
          passRate: applied2.length > 0 ? targetActivated / applied2.length : null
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
  ingestDocument(docPath, text2) {
    this.rejectLegacyExperienceWrite();
    if (typeof docPath !== "string" || !docPath || docPath.length > 512 || docPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(docPath) || docPath.split(/[\\/]/).some((segment) => segment === ".." || segment === ""))
      throw new Error("KNOWLEDGE_DOC_PATH_INVALID");
    if (typeof text2 !== "string" || !text2.trim()) throw new Error("KNOWLEDGE_DOC_BODY_INVALID");
    if (text2.length > 2e6) throw new Error("KNOWLEDGE_DOC_BODY_TOO_LARGE");
    const entry = documentEntry(docPath, text2);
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
    const resolved = this.readOnlySnapshot(context);
    if (!resolved) throw new Error("KNOWLEDGE_SNAPSHOT_UNAVAILABLE");
    const snapshot2 = { context: resolved.context, records: resolved.records, snapshotDigest: resolved.snapshotDigest };
    this.store.saveSnapshot(this.snapshotKey(context, runId), snapshot2);
    return snapshot2;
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
export {
  KnowledgeService,
  TEMPLATE_MAX_ASSET_BYTES,
  TEMPLATE_MAX_BASE64_CHARS,
  resolveHybridRuntime
};
//# sourceMappingURL=service.js.map
