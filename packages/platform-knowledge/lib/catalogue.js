// src/catalogue.ts
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

// src/safety.ts
var SAFE_SEED_TOPIC_LIMIT = 16;

// src/catalogue.ts
var name = "ec-platform-knowledge-catalogue";
var inject = [];
var ENTRY_LIMIT = 2e3;
var KNOWLEDGE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
var HEX64 = /^[0-9a-f]{64}$/;
var TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
var FILE_KEYS = ["schemaVersion", "updatedAt", "entries"];
var ENTRY_KEYS = ["knowledgeId", "digest", "topics", "pluginId", "reviewedAt", "reviewRef"];
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function keysWithin(value, allowed) {
  return Reflect.ownKeys(value).every((key) => typeof key === "string" && allowed.includes(key));
}
function parseCatalogueTopics(value) {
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
function parseApprovedCatalogue(value) {
  const invalid = (field) => new Error(`KNOWLEDGE_CATALOGUE_INVALID: ${field}`);
  if (!isPlainObject(value) || !keysWithin(value, FILE_KEYS)) throw invalid("schemaVersion/updatedAt/entries");
  if (value.schemaVersion !== 1) throw invalid("schemaVersion");
  if (value.updatedAt !== void 0 && typeof value.updatedAt !== "string") throw invalid("updatedAt");
  const rawEntries = value.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > ENTRY_LIMIT) throw invalid("entries");
  const seen = /* @__PURE__ */ new Set();
  return rawEntries.map((raw, index) => {
    if (!isPlainObject(raw) || !keysWithin(raw, ENTRY_KEYS)) throw invalid(`entries[${index}]`);
    const { knowledgeId, digest, topics, pluginId, reviewedAt, reviewRef } = raw;
    if (typeof knowledgeId !== "string" || !KNOWLEDGE_ID.test(knowledgeId)) throw invalid(`entries[${index}].knowledgeId`);
    if (typeof digest !== "string" || !HEX64.test(digest)) throw invalid(`entries[${index}].digest`);
    const parsedTopics = parseCatalogueTopics(topics);
    if (!parsedTopics) throw invalid(`entries[${index}].topics`);
    if (pluginId !== void 0 && typeof pluginId !== "string") throw invalid(`entries[${index}].pluginId`);
    if (reviewedAt !== void 0 && typeof reviewedAt !== "string") throw invalid(`entries[${index}].reviewedAt`);
    if (reviewRef !== void 0 && typeof reviewRef !== "string") throw invalid(`entries[${index}].reviewRef`);
    if (seen.has(knowledgeId)) throw invalid("entries[duplicate].knowledgeId");
    seen.add(knowledgeId);
    const entry = { knowledgeId, digest, topics: Object.freeze(parsedTopics) };
    if (pluginId !== void 0) entry.pluginId = pluginId;
    if (reviewedAt !== void 0) entry.reviewedAt = reviewedAt;
    if (reviewRef !== void 0) entry.reviewRef = reviewRef;
    return entry;
  });
}
function loadApprovedCatalogue(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("KNOWLEDGE_CATALOGUE_PATH_INVALID");
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("KNOWLEDGE_CATALOGUE_UNREADABLE");
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("KNOWLEDGE_CATALOGUE_INVALID");
  }
  return parseApprovedCatalogue(value);
}
function validateConfig(config) {
  if (!isPlainObject(config) || !keysWithin(config, ["path"])) {
    throw new Error("KNOWLEDGE_CATALOGUE_CONFIG_INVALID");
  }
  const { path } = config;
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) {
    throw new Error("KNOWLEDGE_CATALOGUE_CONFIG_INVALID");
  }
  return { path };
}
function abstractionDigest(value) {
  return createHash("sha256").update(JSON.stringify([
    value.applicability,
    value.method,
    value.validationStrategy,
    value.limitations,
    value.syntheticCases.map((c) => [c.input, c.expected]),
    value.version
  ]), "utf8").digest("hex");
}
var topicsKey = (topics) => JSON.stringify([...topics].sort());
function createCatalogueChecker(entries) {
  const approved = new Set(entries.map((entry) => `${entry.digest}|${topicsKey(entry.topics)}`));
  return (value, topics = []) => {
    try {
      return approved.has(`${abstractionDigest(value)}|${topicsKey([...topics])}`) ? "ALLOW" : "REJECT";
    } catch {
      return "REJECT";
    }
  };
}
function catalogueTopicVocabulary(entries) {
  const vocabulary = /* @__PURE__ */ new Set();
  for (const entry of entries) for (const topic of entry.topics) vocabulary.add(topic);
  return vocabulary;
}
function apply(ctx, config) {
  const { path } = validateConfig(config);
  const entries = loadApprovedCatalogue(path);
  ctx.provide("clinicalKnowledgeSafetyChecker", createCatalogueChecker(entries));
  ctx.provide("clinicalKnowledgeTopicVocabulary", catalogueTopicVocabulary(entries));
}
export {
  abstractionDigest,
  apply,
  catalogueTopicVocabulary,
  createCatalogueChecker,
  inject,
  loadApprovedCatalogue,
  name,
  parseApprovedCatalogue,
  validateConfig
};
//# sourceMappingURL=catalogue.js.map
