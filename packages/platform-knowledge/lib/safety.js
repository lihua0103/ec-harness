// src/safety.ts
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
    if (!exact(value, ["knowledgeId", "topics", "abstraction"]) || typeof value.knowledgeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value.knowledgeId)) return void 0;
    const topics = parseSafeTopics(value.topics);
    if (!topics) return void 0;
    const parsed = parseSafeCapture({
      schemaVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000000",
      abstraction: value.abstraction
    });
    return parsed ? Object.freeze({ knowledgeId: value.knowledgeId, topics: Object.freeze(topics), abstraction: parsed.abstraction }) : void 0;
  } catch {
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
    if (!exact(value, ["schemaVersion", "idempotencyKey", "abstraction"]) || value.schemaVersion !== 1 || typeof value.idempotencyKey !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.idempotencyKey)) return void 0;
    const a = value.abstraction;
    if (!exact(a, ["applicability", "method", "validationStrategy", "limitations", "syntheticCases", "version"]) || !list(a.applicability) || !text(a.method, 4096) || !text(a.validationStrategy, 512) || !list(a.limitations) || typeof a.version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(a.version) || !Array.isArray(a.syntheticCases) || !a.syntheticCases.length || a.syntheticCases.length > 16 || !a.syntheticCases.every((c) => exact(c, ["input", "expected"]) && text(c.input, 1024) && text(c.expected, 1024))) return void 0;
    return freeze(structuredClone(value));
  } catch {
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
  SAFE_SEED_TOPIC_LIMIT,
  checkSafeAbstraction,
  createApprovedAbstractionChecker,
  parseSafeCapture,
  parseSafeSeed
};
//# sourceMappingURL=safety.js.map
