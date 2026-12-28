// src/safety.ts
var CARD_SCENARIO_FAMILIES = [
  "visit-applicability",
  "date-window",
  "visit-design",
  "form-design",
  "field-design",
  "rule-design"
];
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
export {
  CARD_CONFLICT_RELATIONS,
  CARD_PAGES,
  CARD_SCENARIO_FAMILIES,
  CARD_SLOT_MISSING_BEHAVIORS,
  KNOWLEDGE_CARD_META_INVALID,
  SAFE_SEED_TOPIC_LIMIT,
  checkSafeAbstraction,
  createApprovedAbstractionChecker,
  isCardScenarioFamily,
  parseCardMeta,
  parseSafeCapture,
  parseSafeSeed
};
//# sourceMappingURL=safety.js.map
