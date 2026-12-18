// src/review-delegation.ts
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

// src/schema.ts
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

// src/review-delegation.ts
var REVIEW_PURPOSES = Object.freeze({
  "/review/candidates": "knowledge.review.read",
  "/review/candidates/accept": "knowledge.review.accept",
  "/review/candidates/detail": "knowledge.review.detail"
});
var isReviewPath = (path2) => Object.hasOwn(REVIEW_PURPOSES, path2);
var pending;
var consumed = false;
function installKnowledgeReviewDelegation(installed) {
  if (consumed || pending || typeof installed?.sign !== "function")
    throw new Error("KNOWLEDGE_CONFIG_INVALID:reviewDelegation");
  pending = installed;
}
function takeKnowledgeReviewDelegation() {
  const installed = pending;
  pending = void 0;
  consumed = true;
  return installed;
}
var denied = () => new Error("KNOWLEDGE_SERVICE_PRESENTATION_DENIED");
var headerToken = (value) => typeof value === "string" && /^[!-~]+$/.test(value);
async function reviewHeaders(url, path2, principal, body, credentials) {
  try {
    const issuer = credentials.reviewDelegation;
    if (!issuer || principal?.kind !== "operator" || issuer.origin !== url.origin || url.username || url.password || !(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) throw denied();
    const { actorId, kind, orgId, region } = principal;
    const raw = JSON.parse(body);
    const { projectId, pluginId } = raw.context;
    identifier(actorId);
    identifier(orgId);
    identifier(region);
    identifier(projectId);
    identifier(pluginId);
    if (raw.context.orgId !== orgId || raw.context.region !== region || path2 === "/review/candidates" && raw.projectId !== projectId) throw denied();
    const { subjectService, audience, keyId } = issuer;
    if (![subjectService, audience, keyId].every(headerToken)) throw denied();
    const purpose = REVIEW_PURPOSES[path2];
    const detail = path2 === "/review/candidates/detail";
    if (detail) {
      identifier(raw.candidateId);
      if (typeof raw.expectedRevision !== "number" || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1) throw denied();
    }
    const now = Date.now();
    const presentation = JSON.stringify({
      subjectService,
      audience,
      keyId,
      purposes: [purpose],
      notBefore: new Date(now).toISOString(),
      notAfter: new Date(now + 6e4).toISOString(),
      delegation: { subject: actorId, kind, projectId }
    });
    const { token, signature } = await issuer.sign(Object.freeze({
      presentation,
      purpose,
      method: "POST",
      path: path2,
      bodySha256: createHash("sha256").update(body).digest("hex"),
      actorId,
      kind
    }), Object.freeze({
      orgId,
      region,
      projectId,
      pluginId,
      ...detail ? { knowledgeId: raw.candidateId, revision: raw.expectedRevision } : {}
    }));
    if (!headerToken(token) || !headerToken(signature) || [credentials.token, credentials.serviceToken, credentials.validatorToken].includes(token)) throw denied();
    return {
      authorization: "Bearer " + token,
      "x-dsh-service-presentation": presentation,
      "x-dsh-purpose": purpose,
      "x-dsh-service-signature": signature
    };
  } catch {
    throw denied();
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

// src/pg/audit-hash.ts
import { createHash as createHash2 } from "node:crypto";
var AUDIT_GENESIS = createHash2("sha256").update("knowledge-audit-genesis-v12").digest("hex");

// src/pg/pg-knowledge-store.ts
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

// src/learning/clinical-correction.ts
var dimensions = ["roleId", "scenario", "edc", "baseline", "visit", "form", "field", "condition"];
var keys = [...dimensions, "before", "after", "reasonCode"];

// src/consumption/form-promotion.ts
var FORM_RANK = Object.freeze({
  card: 0,
  "decision-card": 1,
  checklist: 1,
  skill: 2
});
var KNOWLEDGE_FORMS = Object.freeze(["card", "decision-card", "checklist", "skill"]);

// src/learning/learning-signal-dispatch.ts
var LEARNING_SIGNAL_HYPOTHESIS = Object.freeze({
  "run.failed": "FAILED",
  "run.unknown": "UNKNOWN",
  "qc.completed": "QC",
  "business.clarified": "CORRECTION",
  "run.succeeded": "SUCCEEDED"
});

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

// src/service.ts
var PROJECTION_LEARNING_SIGNAL = Object.freeze({
  "run.failed": "run.failed",
  "run.succeeded": "run.succeeded",
  "qc.completed": "qc.completed",
  "business.clarified": "business.clarified"
});

// src/operator-acceptance.ts
import { createHash as createHash3 } from "node:crypto";

// src/acceptance.ts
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
    const digest2 = evidence.sha256[check.evidence];
    if (typeof digest2 !== "string" || !/^[a-f0-9]{64}$/.test(digest2)) throw new AcceptanceError("ACCEPTANCE_EVIDENCE_DIGEST_MISSING", check.evidence);
    if (!ACCEPTANCE_OPS.includes(check.op)) throw new AcceptanceError("ACCEPTANCE_OP_INVALID", `${label}:${String(check.op)}`);
    if (check.op !== "exists" && check.value === void 0) throw new AcceptanceError("ACCEPTANCE_VALUE_REQUIRED", label);
    jsonPointer(evidence.documents[check.evidence], check.pointer);
    return { evidence: check.evidence, evidenceSha256: digest2, pointer: check.pointer, op: check.op, ...check.value !== void 0 ? { value: check.value } : {} };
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

// src/operator-acceptance.ts
function operatorAcceptance(service, principal, body) {
  for (const key of ["orgId", "region", "actorId", "kind"]) {
    if (body[key] !== void 0) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
  }
  if ((principal.kind ?? "") !== "operator") throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
  const pluginId = String(body.pluginId ?? "");
  const knowledgeId = String(body.knowledgeId ?? "");
  const rawEvidence = body.evidence;
  if (!pluginId.trim() || !knowledgeId.trim() || !rawEvidence || typeof rawEvidence !== "object" || Array.isArray(rawEvidence) || !rawEvidence.documents || typeof rawEvidence.documents !== "object" || Array.isArray(rawEvidence.documents)) {
    throw new Error("KNOWLEDGE_OPERATOR_ACCEPTANCE_INPUT_INVALID");
  }
  const documents = rawEvidence.documents;
  const sha256 = {};
  for (const key of Object.keys(documents)) {
    sha256[key] = createHash3("sha256").update(canonical(documents[key])).digest("hex");
  }
  const evidence = { documents, sha256 };
  const context = {
    pluginId,
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
  return (async () => {
    const revision = body.revision !== void 0 ? Number(body.revision) : service.get(context, knowledgeId).revision;
    const record = service.get(context, knowledgeId, revision);
    const suite = buildAcceptanceSuite({ record, spec: body.spec, evidence });
    const unregister = service.registerValidator(pluginId, suite);
    try {
      const operatorValidator = { actorId: `operator:${principal.actorId}`, kind: "validator" };
      const out = await service.validate(context, knowledgeId, revision, suite.id, operatorValidator);
      return {
        outcome: out.state === "ACTIVE" ? "ACTIVATED" : "NOT_ACTIVATED",
        knowledgeId,
        revision,
        suiteId: suite.id,
        candidateDigest: record.contentDigest
      };
    } finally {
      unregister();
    }
  })();
}

// src/http.ts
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
var CLINICAL_OPEN_ROUTE = "/learning/cases/open-clinical";
var CLINICAL_PATTERNS_ROUTE = "/learning/clinical-patterns";
function patternRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "pluginId" && k !== "cases") || !Array.isArray(body.cases) || !body.cases.length || body.cases.length > 200)
    throw new Error("CLINICAL_PATTERN_INPUT_INVALID");
  identifier(body.pluginId);
  const cases = body.cases.map((ref) => {
    if (!ref || typeof ref !== "object" || Array.isArray(ref) || Object.keys(ref).some((k) => k !== "projectId" && k !== "caseId"))
      throw new Error("CLINICAL_PATTERN_INPUT_INVALID");
    identifier(ref.projectId);
    identifier(ref.caseId);
    return { projectId: ref.projectId, caseId: ref.caseId };
  });
  return { pluginId: body.pluginId, cases };
}
function requireClinicalDelivery(principal, context, input) {
  if (principal.kind !== "service" || !principal.actorId?.trim() || !principal.orgId?.trim() || !principal.region?.trim() || context?.orgId !== principal.orgId || context.region !== principal.region || typeof context.projectId !== "string" || !context.projectId.trim() || typeof context.pluginId !== "string" || !Array.isArray(principal.pluginIds) || !principal.pluginIds.includes(context.pluginId) || !input.sourceEvent?.semantics?.clinical || input.hypothesisKey !== "PENDING_ANALYSIS" || input.category !== void 0) throw new Error("CLINICAL_DELIVERY_FORBIDDEN");
}
function projectLearningCase(record) {
  if (!record.sourceEvent?.semantics?.clinical) return record;
  const { semantics, payloadVersion, ...sourceEvent } = record.sourceEvent;
  return { ...record, sourceEvent };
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
  const text = (key) => typeof raw[key] === "string" && raw[key].trim() !== "" ? raw[key] : void 0;
  const scenarioId = text("scenarioId");
  const edcFamily = text("edcFamily");
  const purpose = text("purpose");
  if (scenarioId === void 0 && edcFamily === void 0 && purpose === void 0) return void 0;
  return {
    ...scenarioId !== void 0 ? { scenarioId } : {},
    ...edcFamily !== void 0 ? { edcFamily } : {},
    ...purpose !== void 0 ? { purpose } : {}
  };
}
var ROUTES = {
  [CLINICAL_PATTERNS_ROUTE]: (service, principal, body, options) => {
    const input = patternRequest(body);
    return service.clinicalPatterns(principal, input, (request) => {
      try {
        const grant = options.resolveClinicalGrant?.(request);
        if (grant instanceof Promise) void grant.catch(() => void 0);
        else if (grant?.authorized === true) return grant;
      } catch {
      }
      throw new Error("CLINICAL_PATTERN_FORBIDDEN");
    });
  },
  "/learning/capture-safe": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED");
    const raw = body.context;
    if (Object.keys(body).some((key) => !["context", "input", "sourceRunId"].includes(key)) || "sourceRunId" in body && (typeof body.sourceRunId !== "string" || !body.sourceRunId.trim() || raw?.pluginId !== "dm-dvp") || !raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !["pluginId", "orgId", "region", "projectId"].includes(key)))
      return { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFE_SHAPE_INVALID" };
    return service.captureSafeAbstract(
      contextFrom(principal, body),
      body.input,
      principal.actorId,
      body.sourceRunId
    );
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
  "/learning/cases/open": (service, principal, body) => {
    const sourceEvent = body.sourceEvent;
    if (sourceEvent?.semantics?.clinical !== void 0) throw new Error("CLINICAL_DELIVERY_FORBIDDEN");
    return service.learningCaseOpen(contextFrom(principal, body), {
      sourceEvent,
      hypothesisKey: String(body.hypothesisKey ?? ""),
      ...typeof body.category === "string" ? { category: body.category } : {}
    });
  },
  [CLINICAL_OPEN_ROUTE]: (service, principal, body) => {
    const input = { sourceEvent: body.sourceEvent, hypothesisKey: body.hypothesisKey };
    if (Object.keys(body).some((k) => !["context", "sourceEvent", "hypothesisKey"].includes(k)))
      throw new Error("CLINICAL_DELIVERY_FORBIDDEN");
    requireClinicalDelivery(principal, body.context, input);
    return service.learningCaseOpen(contextFrom(principal, body), input);
  },
  "/learning/cases/list": (service, principal, body) => service.learningCases(contextFrom(principal, body), {
    ...typeof body.status === "string" ? { status: body.status } : {},
    ...typeof body.limit === "number" ? { limit: body.limit } : {},
    // caseId 透传单条核验；非字符串（含 null）由 learningCases 按既有 KNOWLEDGE_ID_INVALID 拒绝。
    ...body.caseId !== void 0 ? { caseId: body.caseId } : {}
  }).map(projectLearningCase),
  "/learning/cases/dispose": (service, principal, body) => projectLearningCase(service.learningCaseDispose(
    contextFrom(principal, body),
    String(body.caseId ?? ""),
    body.disposition,
    typeof body.reason === "string" ? body.reason : void 0,
    principal,
    body.expectedUpdatedAt
  )),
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
  "/releases/list": (service, principal, body) => {
    if (body.releaseId !== void 0) {
      if (typeof body.releaseId !== "string" || body.pluginId !== void 0 || body.state !== void 0 || body.limit !== void 0 || body.after !== void 0)
        throw new Error("RELEASE_LOOKUP_INPUT_MIXED");
      return service.getRelease(principal, body.releaseId) ?? null;
    }
    if (body.after !== void 0 && (typeof body.after !== "object" || body.after === null || !("createdAt" in body.after) || typeof body.after.createdAt !== "string" || !("releaseId" in body.after) || typeof body.after.releaseId !== "string")) {
      throw new Error("RELEASE_CURSOR_INVALID");
    }
    return service.releasesList(principal, {
      ...body.after ? { after: { createdAt: body.after.createdAt, releaseId: body.after.releaseId } } : {},
      pluginId: String(body.pluginId ?? ""),
      ...typeof body.state === "string" ? { state: body.state } : {},
      ...typeof body.limit === "number" ? { limit: body.limit } : {}
    });
  },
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
  "/review/candidates": (service, principal, body, _options, scope) => service.reviewCandidates(principal, contextFrom(principal, body), {
    ...typeof body.pluginId === "string" ? { pluginId: body.pluginId } : {},
    ...typeof body.projectId === "string" ? { projectId: body.projectId } : {},
    ...typeof body.candidateId === "string" ? { candidateId: body.candidateId } : {},
    ...typeof body.limit === "number" ? { limit: body.limit } : {}
  }, scope),
  "/review/candidates/detail": (service, principal, body, _options, scope) => service.readReviewCandidate(principal, {
    knowledgeId: body.candidateId,
    revision: body.expectedRevision,
    projectId: contextFrom(principal, body).projectId
  }, scope),
  "/review/candidates/accept": (service, principal, body, _options, scope) => service.acceptReviewCandidate(
    principal,
    contextFrom(principal, body),
    String(body.candidateId ?? ""),
    Number(body.expectedRevision ?? 0),
    scope
  ),
  // 操作者证据验收：按调用方提交的规格与证据临时构建验证套件、执行、落回执；仅 operator 主体，
  // 请求体不得自报身份字段；套件随请求注册、验收后即注销，不绕过 requireApprovedValidators。
  "/acceptance/operator": (service, principal, body) => operatorAcceptance(service, principal, body),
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
    return service.readOnlySnapshot(context);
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
    if (principal.pluginIds && !principal.pluginIds.includes(context.pluginId)) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    const families = raw.scenarioFamilies;
    if (families !== void 0 && (!Array.isArray(families) || !families.length || !families.every((value) => CARD_SCENARIO_FAMILIES.includes(value)))) throw new Error("KNOWLEDGE_REQUEST_INVALID");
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
      ...families !== void 0 ? { scenarioFamilies: families } : {},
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
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.runId !== "string" || !body.runId.trim())
      throw new Error("KNOWLEDGE_CITATIONS_REQUEST_INVALID");
    return { items: service.runCitationFacts(body.runId, principal) };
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
  }),
  // PRJ-02/04：项目档案抽取登记——operator/service 治理动作；actor 取连接身份，请求体不得自报。
  "/project-profile/registrations": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.projectId !== "string" || !body.projectId.trim() || typeof body.inputDigest !== "string" || !/^[a-f0-9]{64}$/.test(body.inputDigest) || typeof body.protocolVersion !== "string" || !body.protocolVersion.trim() || typeof body.alsVersion !== "string" || !body.alsVersion.trim() || body.document === null || typeof body.document !== "object" || Array.isArray(body.document) || body.actor !== void 0)
      throw new Error("KNOWLEDGE_PROFILE_REGISTER_INVALID");
    return service.registerProfileExtraction(principal, {
      projectId: body.projectId,
      inputDigest: body.inputDigest,
      protocolVersion: body.protocolVersion,
      alsVersion: body.alsVersion,
      document: body.document
    });
  }
};
var SERVICE_ROUTES = /* @__PURE__ */ new Set([
  CLINICAL_OPEN_ROUTE,
  CLINICAL_PATTERNS_ROUTE,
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
  ...Object.keys(REVIEW_PURPOSES),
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
  setClinicalReviewAuthority(authority) {
    this.service.setClinicalReviewAuthority(authority);
  }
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
    if (input.sourceEvent?.semantics?.clinical !== void 0) requireClinicalDelivery(principal, context, input);
    return Promise.resolve(this.service.learningCaseOpen(context, input));
  }
  learningCases(principal, context, options) {
    return Promise.resolve(this.service.learningCases(context, options).map(projectLearningCase));
  }
  learningCaseDispose(principal, context, caseId, disposition, reason, expectedUpdatedAt) {
    return Promise.resolve(projectLearningCase(this.service.learningCaseDispose(context, caseId, disposition, reason, principal, expectedUpdatedAt)));
  }
  proposeFromCase(context, principal, input) {
    return Promise.resolve(
      this.service.proposeFromCase(context, principal, input)
    );
  }
  releasesList(principal, input) {
    return Promise.resolve(this.service.releasesList(principal, input));
  }
  getReleaseSync(principal, releaseId) {
    return this.service.getRelease(principal, releaseId);
  }
  getRelease(principal, releaseId) {
    return Promise.resolve(this.getReleaseSync(principal, releaseId));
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
  /** 与生产 HTTP 入口同样在同步租户事务内完成查询和验收，机构只取认证主体。 */
  reviewInTenant(principal, operation) {
    if (process.env.NODE_ENV !== "production") return operation();
    if (principal.kind !== "operator" || !principal.orgId) throw new Error("KNOWLEDGE_REVIEW_NOT_ALLOWED");
    return this.service.runInLearningTenant(principal.orgId, operation);
  }
  reviewCandidates(principal, context, options = {}) {
    return Promise.resolve(this.reviewInTenant(principal, () => this.service.reviewCandidates(principal, context, options)));
  }
  acceptReviewCandidate(principal, context, input) {
    return Promise.resolve(this.reviewInTenant(principal, () => this.service.acceptReviewCandidate(principal, context, input.candidateId, input.expectedRevision)));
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
  runCitationFacts(runId, principal) {
    return Promise.resolve(this.service.runCitationFacts(runId, principal));
  }
  coverageFacts(principal, filter = {}) {
    return Promise.resolve(this.service.coverageFacts(principal, filter));
  }
  projectProfile(projectId) {
    return Promise.resolve(this.service.projectProfile(projectId));
  }
  /** 验证镜头读取转发：同进程直接转发 service（KNW-10；查看者名册由服务端装配裁决）。 */
  readCandidate(principal, input) {
    const { projectId, knowledgeId, revision } = input;
    return Promise.resolve(this.reviewInTenant(principal, () => projectId !== void 0 ? this.service.readReviewCandidate(principal, { knowledgeId, revision, projectId }) : this.service.readCandidate(principal, { knowledgeId, revision })));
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
   *  引用沿用调用主体，档案方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
  runCitationFacts(runId, principal) {
    return this.call("/citations", {
      principal: principal ?? { actorId: "service:platform-control", kind: "service" },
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
  /** 具名复核只用绑定项目和修订的签名路由。旧验证镜头仅返回公开投影。 */
  readCandidate(principal, input) {
    const { projectId, knowledgeId, revision } = input;
    if (projectId !== void 0) {
      return this.call("/review/candidates/detail", {
        principal,
        body: {
          context: { pluginId: "review", projectId, orgId: principal.orgId, region: principal.region },
          candidateId: knowledgeId,
          expectedRevision: revision
        }
      });
    }
    if (process.env.NODE_ENV === "production" || this.credentials.reviewDelegation)
      return Promise.reject(new Error("KNOWLEDGE_VALIDATION_FORBIDDEN"));
    return this.call("/lens/read", {
      principal,
      body: { knowledgeId: input.knowledgeId, ...input.revision !== void 0 ? { revision: input.revision } : {} }
    });
  }
  /** 操作者证据验收转发：POST /acceptance/operator——operator 主体走转发头，规格与证据随请求体上行，
   *  sha256 由服务端按规范化 JSON 计算；套件随请求临时注册、验收后注销，非 2xx 错误码原样带出。 */
  operatorAcceptance(principal, input) {
    return this.call("/acceptance/operator", { principal, body: input });
  }
  baseUrl;
  credentials;
  constructor(baseUrl, credentials = {}) {
    this.baseUrl = baseUrl;
    this.credentials = typeof credentials === "string" ? { token: credentials } : credentials;
  }
  async call(path2, init = {}) {
    let principal = init.principal;
    let authorization;
    const url = new URL(path2, this.baseUrl);
    const body = JSON.stringify(init.body ?? {});
    const headers = { "content-type": "application/json" };
    const review = isReviewPath(path2);
    if (review) {
      Object.assign(headers, await reviewHeaders(url, path2, principal, body, this.credentials));
      principal = void 0;
    } else if (SERVICE_ROUTES.has(path2)) {
      const credential = path2 === "/receipt/apply" ? this.credentials.validatorToken ?? this.credentials.serviceToken : this.credentials.serviceToken ?? this.credentials.validatorToken;
      if (credential !== void 0) {
        authorization = `Bearer ${credential}`;
        principal = void 0;
      } else if (this.credentials.token !== void 0) {
        authorization = `Bearer ${this.credentials.token}`;
      }
    } else if (this.credentials.token !== void 0) {
      authorization = `Bearer ${this.credentials.token}`;
    }
    const correlationId = this.credentials.correlationId?.();
    if (correlationId !== void 0) headers["x-correlation-id"] = correlationId;
    if (authorization !== void 0) headers.authorization = authorization;
    if (principal) {
      headers["x-dsh-subject"] = principal.actorId;
      if (principal.kind !== void 0) headers["x-dsh-kind"] = principal.kind;
      if (principal.orgId !== void 0) headers["x-dsh-org"] = principal.orgId;
      if (principal.region !== void 0) headers["x-dsh-region"] = principal.region;
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      ...review ? { redirect: "error" } : {}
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
    const clinical = input.sourceEvent?.semantics?.clinical !== void 0;
    if (clinical) {
      requireClinicalDelivery(principal, context, input);
      if (!this.credentials.serviceToken?.trim()) throw new Error("CLINICAL_DELIVERY_FORBIDDEN");
    }
    return this.call(clinical ? CLINICAL_OPEN_ROUTE : "/learning/cases/open", {
      principal,
      body: { context, ...input }
    });
  }
  learningCases(principal, context, options) {
    return this.call("/learning/cases/list", { principal, body: { context, ...options } });
  }
  learningCaseDispose(principal, context, caseId, disposition, reason, expectedUpdatedAt) {
    return this.call("/learning/cases/dispose", {
      principal,
      body: { context, caseId, disposition, expectedUpdatedAt, ...reason !== void 0 ? { reason } : {} }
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
  /** 单读发布复用 /releases/list 内部 RPC（releaseId 互斥分流）；空结果按 null 传输、归还为
   *  undefined；旧服务若按列表形状应答，拒按单条采信。 */
  getRelease(principal, releaseId) {
    return this.call("/releases/list", { principal, body: { releaseId } }).then((result) => {
      if (Array.isArray(result)) throw new Error("RELEASE_LOOKUP_LIST_UNEXPECTED");
      return result ?? void 0;
    });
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
    const { pluginId, projectId, orgId, region } = context;
    return this.call("/review/candidates", {
      principal,
      body: {
        context: { pluginId, projectId, orgId, region },
        pluginId: options.pluginId,
        projectId: options.projectId ?? projectId,
        candidateId: options.candidateId,
        limit: options.limit
      }
    });
  }
  acceptReviewCandidate(principal, context, input) {
    const { pluginId, projectId, orgId, region } = context;
    return this.call("/review/candidates/accept", {
      principal,
      body: { context: { pluginId, projectId, orgId, region }, candidateId: input.candidateId, expectedRevision: input.expectedRevision }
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
export {
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess,
  installKnowledgeReviewDelegation,
  takeKnowledgeReviewDelegation
};
//# sourceMappingURL=access.js.map
