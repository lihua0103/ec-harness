// src/schema.ts
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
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
function invalid() {
  throw new Error("CLINICAL_CORRECTION_INVALID");
}
function closed(value, expected) {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== expected.length) invalid();
  for (const key of expected) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) invalid();
  }
}
function controlledId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value) || /^(any|all|null|undefined|unknown|wildcard)$/i.test(value)) invalid();
}
function scopeProfile(scope, pluginId) {
  controlledId(scope.scenario);
  const profile = profiles.find((p) => Object.hasOwn(p.rolesByScenario, scope.scenario));
  if (!profile || pluginId !== void 0 && pluginId !== profile.pluginId || !profile.rolesByScenario[scope.scenario].includes(scope.roleId)) invalid();
  for (const key of dimensions) {
    controlledId(scope[key]);
    const aggregate = profile.pluginId === "ec-clinical-dm-viz" && (key === "visit" || key === "form");
    if (aggregate ? scope[key] !== "NA" : /^na$/i.test(scope[key])) invalid();
  }
  return profile;
}
function action(profile, value) {
  if (typeof value !== "string" || !Object.hasOwn(profile.actions, value)) invalid();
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
  if (!reasons.includes(validated.reasonCode) || validated.before === validated.after) invalid();
  action(profile, validated.before);
  action(profile, validated.after);
  return Object.freeze({ ...validated });
}
function clinicalAdvice(value, part = "action") {
  const parsed = parseClinicalCorrection(value);
  const profile = scopeProfile(parsed);
  if (part === "action") return action(profile, parsed.after);
  if (part !== "roleCheck" || !Object.hasOwn(profile.roleChecks, parsed.roleId)) invalid();
  return profile.roleChecks[parsed.roleId];
}
function compareClinicalRows(beforeRows, afterRows, pluginId, reasonCode) {
  if (!Array.isArray(beforeRows) || !Array.isArray(afterRows) || !beforeRows.length && !afterRows.length || !reasons.includes(reasonCode) || typeof pluginId !== "string") invalid();
  const byScope = /* @__PURE__ */ new Map();
  const scopeKey = (s) => JSON.stringify(dimensions.map((k) => s[k]));
  function index(rows) {
    const entries = /* @__PURE__ */ new Map();
    for (const row of rows) {
      closed(row, ["key", "scope", "action"]);
      controlledId(row.key);
      if (entries.has(row.key)) invalid();
      closed(row.scope, dimensions);
      action(scopeProfile(row.scope, pluginId), row.action);
      entries.set(row.key, row);
      const k = scopeKey(row.scope);
      if (!byScope.has(k)) byScope.set(k, /* @__PURE__ */ new Set());
      byScope.get(k).add(row.key);
    }
    return entries;
  }
  const before = index(beforeRows);
  const after = index(afterRows);
  const deltas = [];
  for (const key of [.../* @__PURE__ */ new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    if (!a || !b) {
      deltas.push({ key, state: "HOLD", reason: a ? "REMOVED" : "ADDED" });
      continue;
    }
    const changed = dimensions.filter((k) => a.scope[k] !== b.scope[k]);
    if (changed.length) {
      deltas.push({ key, state: "HOLD", reason: "REMAPPED", changed });
    } else if (byScope.get(scopeKey(a.scope)).size > 1) {
      deltas.push({ key, state: "HOLD", reason: "AMBIGUOUS_SCOPE" });
    } else if (a.action !== b.action) {
      const clinical = parseClinicalCorrection({ ...b.scope, before: a.action, after: b.action, reasonCode }, pluginId);
      deltas.push({ key, state: "REVIEW", clinical });
    }
  }
  return deltas;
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
function normalizeSignalSummary(value, event) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const summary = value;
  if (Object.keys(summary).some((key) => !SIGNAL_SUMMARY_KEYS.has(key))) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (typeof summary.kind !== "string" || !SOURCE_EVENT_KINDS.includes(summary.kind) || summary.kind !== event.kind) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (!boundedReference(summary.runId) || summary.runId !== event.runId) throw new Error("LEARNING_CASE_SOURCE_INVALID");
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
function parseSignalClinicalSemantics(value, event) {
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
    clinical: normalizeSignalSummary(fields.clinical, event)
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
  const event = value;
  if (typeof event.eventId !== "string" || typeof event.contributor !== "string" || typeof event.projectionVersion !== "string" || typeof event.runId !== "string" || !SOURCE_EVENT_KINDS.includes(String(event.kind)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  identifier(event.eventId);
  identifier(event.contributor);
  identifier(event.projectionVersion);
  if (event.runId.length > 160) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(String(event.inputDigest)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.artifactDigest !== void 0 && !boundedReference(event.artifactDigest))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.payloadVersion !== void 0 && event.payloadVersion !== 2) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  let semantics;
  if (event.semantics !== void 0) {
    if (isSignalClinicalSemantics(event.semantics)) {
      semantics = parseSignalClinicalSemantics(event.semantics, event);
    } else {
      if (!validSemantics(event.semantics, event.runId)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
      semantics = event.semantics;
      if ("clinical" in semantics) {
        const evidence = semantics.evidence;
        if (event.payloadVersion !== 2 || event.kind !== "revision.manual_edited" || event.contributor !== "platform-control" || event.projectionVersion !== "l01-case/1" || !boundedReference(evidence.correctionId) || evidence.reviewId !== void 0 || event.eventId !== `revision:${event.runId}:correction:${evidence.correctionId}` || evidence.inputDigest !== event.inputDigest || evidence.artifactDigest !== event.artifactDigest)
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
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: event.kind,
    runId: event.runId,
    ...event.inputDigest !== void 0 ? { inputDigest: String(event.inputDigest) } : {},
    ...event.artifactDigest !== void 0 ? { artifactDigest: String(event.artifactDigest) } : {},
    ...event.payloadVersion !== void 0 ? { payloadVersion: event.payloadVersion } : {},
    ...semantics !== void 0 ? { semantics } : {}
  };
}
export {
  clinicalAdvice,
  compareClinicalRows,
  parseClinicalCorrection,
  parseLearningCaseSourceEvent
};
//# sourceMappingURL=learning.js.map
