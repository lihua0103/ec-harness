// src/plan.ts
import { createHash } from "node:crypto";
var PlanError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var identifier = (value) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)) throw new PlanError("PLAN_IDENTIFIER_INVALID", String(value));
};
var digestOf = (value) => createHash("sha256").update(canonical(value)).digest("hex");
function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  throw new PlanError("PLAN_NON_JSON_VALUE");
}
var keyOf = (requirement) => `${requirement.capabilityId}@${requirement.version}`;
function validateProvider(provider) {
  identifier(provider.capabilityId);
  identifier(provider.version);
  identifier(provider.pluginId);
  identifier(provider.pluginVersion);
  if (!/^[a-f0-9]{64}$/.test(provider.artifactDigest)) throw new PlanError("PLAN_ARTIFACT_DIGEST_INVALID", provider.pluginId);
  for (const schema of [provider.protocolVersion, provider.inputSchemaVersion, provider.outputSchemaVersion]) identifier(schema);
  for (const dependency of provider.dependencies) {
    identifier(dependency.capabilityId);
    identifier(dependency.version);
  }
}
var validateIdentity = (identity) => {
  if (!/^[a-f0-9]{64}$/.test(identity.descriptorDigest)) {
    throw new PlanError("PLAN_IDENTITY_INVALID", "descriptorDigest");
  }
  for (const ref of [identity.input, identity.roles, identity.clinicalRoles, identity.view]) {
    if (ref === void 0) continue;
    identifier(ref.version);
    if (!/^[a-f0-9]{64}$/.test(ref.digest)) {
      throw new PlanError("PLAN_IDENTITY_INVALID", `contract ${ref.version}`);
    }
  }
  if (identity.clinicalRoles !== void 0) {
    const snapshot = identity.clinicalRoles;
    if (snapshot.version !== "1") throw new PlanError("PLAN_IDENTITY_INVALID", "clinicalRoles version");
    const recomputed = digestOf({ version: snapshot.version, roles: snapshot.roles, requirements: snapshot.requirements });
    if (recomputed !== snapshot.digest) throw new PlanError("PLAN_IDENTITY_INVALID", "clinicalRoles digest");
  }
};
function resolveExecutionPlan(release2) {
  identifier(release2.appId);
  identifier(release2.version);
  if (!/^[a-f0-9]{64}$/.test(release2.runtimeBundleDigest)) throw new PlanError("PLAN_RUNTIME_DIGEST_INVALID");
  const identity = release2.identity;
  if (identity !== void 0) validateIdentity(identity);
  const providers = /* @__PURE__ */ new Map();
  for (const provider of release2.providers) {
    validateProvider(provider);
    const key = keyOf(provider);
    if (providers.has(key)) throw new PlanError("PLAN_PROVIDER_CONFLICT", key);
    providers.set(key, provider);
  }
  const selected = /* @__PURE__ */ new Map();
  const visiting = /* @__PURE__ */ new Set();
  const visit = (requirement) => {
    const key = keyOf(requirement);
    if (selected.has(key)) return;
    if (visiting.has(key)) throw new PlanError("PLAN_DEPENDENCY_CYCLE", key);
    const provider = providers.get(key);
    if (!provider) throw new PlanError("PLAN_CAPABILITY_MISSING", key);
    visiting.add(key);
    for (const dependency of provider.dependencies) visit(dependency);
    visiting.delete(key);
    selected.set(key, {
      ...provider,
      dependencies: provider.dependencies.map((dependency) => ({ ...dependency }))
    });
  };
  for (const requirement of release2.requiredCapabilities) {
    identifier(requirement.capabilityId);
    identifier(requirement.version);
    visit(requirement);
  }
  const capabilities = [...selected.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const byPlugin = /* @__PURE__ */ new Map();
  for (const capability of capabilities) {
    const key = keyOf(capability);
    const previous = byPlugin.get(capability.pluginId);
    if (previous && (previous.pluginVersion !== capability.pluginVersion || previous.artifactDigest !== capability.artifactDigest)) {
      throw new PlanError("PLAN_PLUGIN_VERSION_CONFLICT", `${previous.key} vs ${key} (${capability.pluginId})`);
    }
    byPlugin.set(capability.pluginId, {
      key,
      pluginVersion: capability.pluginVersion,
      artifactDigest: capability.artifactDigest
    });
  }
  const requirements = release2.requiredCapabilities.map((requirement) => ({ ...requirement })).sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  if (identity === void 0) {
    const body2 = {
      appId: release2.appId,
      appVersion: release2.version,
      runtimeBundleDigest: release2.runtimeBundleDigest,
      requirements,
      capabilities
    };
    return {
      ...body2,
      requirements: requirements.map((requirement) => ({ ...requirement })),
      capabilities: capabilities.map(cloneCapability),
      planDigest: digestOf(body2)
    };
  }
  if (identity.environmentIndependent === true) {
    const body2 = {
      planContractVersion: "3",
      appId: release2.appId,
      appVersion: release2.version,
      descriptorDigest: identity.descriptorDigest,
      requirements,
      capabilities,
      input: identity.input ?? null,
      roles: identity.roles ?? null,
      ...identity.clinicalRoles !== void 0 ? { clinicalRoles: structuredClone(identity.clinicalRoles) } : {},
      view: identity.view ?? null
    };
    return {
      ...body2,
      runtimeBundleDigest: release2.runtimeBundleDigest,
      requirements: requirements.map((requirement) => ({ ...requirement })),
      capabilities: capabilities.map(cloneCapability),
      planDigest: digestOf(body2)
    };
  }
  const body = {
    planContractVersion: "2",
    appId: release2.appId,
    appVersion: release2.version,
    descriptorDigest: identity.descriptorDigest,
    runtimeBundleDigest: release2.runtimeBundleDigest,
    requirements,
    capabilities,
    input: identity.input ?? null,
    roles: identity.roles ?? null,
    ...identity.clinicalRoles !== void 0 ? { clinicalRoles: structuredClone(identity.clinicalRoles) } : {},
    view: identity.view ?? null
  };
  return {
    ...body,
    requirements: requirements.map((requirement) => ({ ...requirement })),
    capabilities: capabilities.map(cloneCapability),
    planDigest: digestOf(body)
  };
}
function cloneCapability(capability) {
  return {
    ...capability,
    dependencies: capability.dependencies.map((dependency) => ({ ...dependency }))
  };
}
function assertPlanMatchesRelease(release2, plan) {
  const expectedContract = release2.identity === void 0 ? "1" : release2.identity.environmentIndependent === true ? "3" : "2";
  const storedContract = plan.planContractVersion ?? "1";
  if (expectedContract !== storedContract) {
    throw new PlanError(
      "PLAN_DIGEST_MISMATCH",
      `plan contract v${storedContract} does not match release identity v${expectedContract}`
    );
  }
  const expected = resolveExecutionPlan(release2);
  if (expected.planDigest !== plan.planDigest) {
    throw new PlanError("PLAN_DIGEST_MISMATCH", `${expected.planDigest} != ${plan.planDigest}`);
  }
  if (canonical(expected) !== canonical(plan)) throw new PlanError("PLAN_CONTENT_MISMATCH");
}

// src/run.ts
var RunError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var states = ["QUEUED", "STARTING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN"];
var terminal = (state) => state === "SUCCEEDED" || state === "FAILED" || state === "CANCELLED" || state === "UNKNOWN";
var emptyBarrier = () => ({
  inputsSettled: false,
  descendantsDone: false,
  artifactsRegistered: false,
  cleanedUp: false
});
var validRunId = (value) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") throw new RunError("RUN_SNAPSHOT_INVALID");
  if (!validRunId(snapshot.runId)) throw new RunError("RUN_ID_INVALID");
  if (!states.includes(snapshot.state)) throw new RunError("RUN_STATE_INVALID", String(snapshot.state));
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) throw new RunError("RUN_REVISION_INVALID");
  if (typeof snapshot.cancelRequested !== "boolean") throw new RunError("RUN_CANCEL_FLAG_INVALID");
  if (!Number.isSafeInteger(snapshot.fencingToken) || snapshot.fencingToken < 0) {
    throw new RunError("RUN_FENCING_TOKEN_INVALID");
  }
  if (snapshot.launchId !== void 0 && !validRunId(snapshot.launchId)) {
    throw new RunError("RUN_LAUNCH_ID_INVALID");
  }
  const barrier = snapshot.barrier;
  if (!barrier || typeof barrier !== "object") throw new RunError("RUN_BARRIER_INVALID");
  for (const key of ["inputsSettled", "descendantsDone", "artifactsRegistered", "cleanedUp"]) {
    if (typeof barrier[key] !== "boolean") throw new RunError("RUN_BARRIER_INVALID", key);
  }
}
function transition(current, event) {
  validateSnapshot(current);
  if (terminal(current.state)) throw new RunError("RUN_TERMINAL", current.state);
  const next = { ...current, revision: current.revision + 1, barrier: { ...current.barrier } };
  switch (event.type) {
    case "cancel":
      next.cancelRequested = true;
      if (current.state === "QUEUED") next.state = "CANCELLED";
      else if (current.state === "STARTING" && !current.launchId) next.state = "CANCELLED";
      break;
    case "dispatch":
      if (current.state !== "QUEUED") throw new RunError("RUN_DISPATCH_STATE_INVALID", current.state);
      if (current.cancelRequested) throw new RunError("RUN_CANCEL_REQUESTED");
      if (!validRunId(event.launchId)) throw new RunError("RUN_LAUNCH_ID_INVALID");
      if (!Number.isSafeInteger(event.fencingToken) || event.fencingToken <= current.fencingToken) {
        throw new RunError("RUN_FENCING_TOKEN_STALE");
      }
      next.state = "STARTING";
      next.launchId = event.launchId;
      next.fencingToken = event.fencingToken;
      break;
    case "started":
      if (current.state !== "STARTING") throw new RunError("RUN_START_STATE_INVALID", current.state);
      next.state = "RUNNING";
      break;
    case "barrier":
      if (current.state !== "RUNNING") throw new RunError("RUN_BARRIER_STATE_INVALID", current.state);
      next.barrier = { ...event.barrier };
      break;
    case "finish":
      if (current.state !== "RUNNING") throw new RunError("RUN_FINISH_STATE_INVALID", current.state);
      if (current.cancelRequested) throw new RunError("RUN_CANCEL_PENDING");
      if (!Object.values(current.barrier).every(Boolean)) {
        throw new RunError("RUN_COMPLETION_BARRIER_INCOMPLETE");
      }
      if (event.exitProven !== true) {
        throw new RunError("RUN_EXIT_UNPROVEN");
      }
      next.state = "SUCCEEDED";
      break;
    case "fail":
      if (!event.reason.trim()) throw new RunError("RUN_FAILURE_REASON_REQUIRED");
      next.state = "FAILED";
      next.reason = event.reason;
      break;
    case "unknown":
      if (!event.reason.trim()) throw new RunError("RUN_UNKNOWN_REASON_REQUIRED");
      next.state = "UNKNOWN";
      next.reason = event.reason;
      break;
    // FAL-12：网关错误退避重派——只在运行中（STARTING/RUNNING）复位为 QUEUED，由调用方按退避到期
    // 重新派发；同一 Work 的失败收口（FAILED/UNKNOWN）不走这里，重试必须建新 Run。
    case "retry":
      if (current.state !== "STARTING" && current.state !== "RUNNING") {
        throw new RunError("RUN_RETRY_STATE_INVALID", current.state);
      }
      if (current.cancelRequested) throw new RunError("RUN_CANCEL_PENDING");
      if (!event.reason.trim()) throw new RunError("RUN_RETRY_REASON_REQUIRED");
      next.state = "QUEUED";
      next.barrier = emptyBarrier();
      delete next.launchId;
      break;
    case "cancel-settled":
      if (!current.cancelRequested) throw new RunError("RUN_CANCEL_NOT_REQUESTED");
      if (current.state !== "STARTING" && current.state !== "RUNNING") {
        throw new RunError("RUN_CANCEL_SETTLE_STATE_INVALID", current.state);
      }
      next.state = "CANCELLED";
      break;
    default:
      throw new RunError("RUN_EVENT_INVALID");
  }
  return next;
}
var RunLedger = class _RunLedger {
  constructor(runId, initial) {
    this.runId = runId;
    if (!validRunId(runId)) throw new RunError("RUN_ID_INVALID");
    if (initial) {
      validateSnapshot(initial);
      if (initial.runId !== runId) throw new RunError("RUN_SNAPSHOT_RUN_ID_MISMATCH");
    }
    this.snapshotValue = initial ? { ...initial, barrier: { ...initial.barrier } } : {
      runId,
      state: "QUEUED",
      revision: 1,
      cancelRequested: false,
      fencingToken: 0,
      barrier: emptyBarrier()
    };
  }
  runId;
  snapshotValue;
  static fromSnapshot(snapshot) {
    return new _RunLedger(snapshot.runId, snapshot);
  }
  snapshot() {
    return { ...this.snapshotValue, barrier: { ...this.snapshotValue.barrier } };
  }
  /** Every accepted event advances revision; stale writers never overwrite newer facts. */
  apply(event, expectedRevision) {
    const current = this.snapshotValue;
    if (expectedRevision !== current.revision) {
      throw new RunError("RUN_REVISION_STALE", `${expectedRevision} != ${current.revision}`);
    }
    const next = transition(current, event);
    this.snapshotValue = next;
    return this.snapshot();
  }
};

// src/knowledge/guidance-snapshot.ts
import { createHash as createHash2 } from "node:crypto";
var GUIDANCE_SNAPSHOT_MISMATCH = "GUIDANCE_SNAPSHOT_MISMATCH";
var GUIDANCE_DIGEST_STRICT_ENV = "GUIDANCE_DIGEST_STRICT";
var canonical2 = (value) => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical2).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical2(record[key])}`).join(",")}}`;
  }
  return "null";
};
var compareCodeUnits = (left, right) => left < right ? -1 : left > right ? 1 : 0;
var compareRoles = (left, right) => compareCodeUnits(left.roleId, right.roleId) || compareCodeUnits(left.version, right.version) || compareCodeUnits(left.guidance, right.guidance);
var roleKey = (role) => `${role.roleId}@${role.version}`;
function digestRoles(roles) {
  const body = [...roles].sort(compareRoles).map(({ roleId, version, guidance }) => ({ roleId, version, guidance }));
  return createHash2("sha256").update(canonical2(body)).digest("hex");
}
function normalizeRoles(rawRoles, atHop) {
  const roles = [];
  const differences = [];
  const seen = /* @__PURE__ */ new Map();
  for (const raw of rawRoles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      differences.push({ atHop, reason: "ROLE_INVALID", message: "\u89D2\u8272\u6761\u76EE\u4E0D\u662F\u5BF9\u8C61" });
      continue;
    }
    const record = raw;
    const roleId = typeof record.roleId === "string" ? record.roleId : typeof record.id === "string" ? record.id : void 0;
    const version = typeof record.version === "string" ? record.version : void 0;
    if (!roleId || roleId.trim() === "" || !version || version.trim() === "") {
      differences.push({
        atHop,
        reason: "ROLE_INVALID",
        message: "\u89D2\u8272\u6761\u76EE\u7F3A\u5C11 roleId/version",
        ...roleId && roleId.trim() !== "" ? { roleId } : {}
      });
      continue;
    }
    const guidance = record.guidance;
    if (typeof guidance !== "string" || guidance.trim() === "") {
      differences.push({
        atHop,
        reason: "MISSING_GUIDANCE",
        roleId,
        version,
        message: `\u89D2\u8272 ${roleId}@${version} \u7F3A\u5C11\u6307\u5BFC\u8BED\uFF08\u4E0D\u56DE\u9000\u9ED8\u8BA4\u6307\u5BFC\u8BED\uFF09`
      });
      continue;
    }
    const key = `${roleId}@${version}`;
    const previous = seen.get(key);
    if (previous) {
      if (previous.guidance !== guidance) {
        differences.push({
          atHop,
          reason: "ROLE_CHANGED",
          roleId,
          version,
          message: `\u89D2\u8272 ${key} \u91CD\u590D\u51FA\u73B0\u4E14\u6307\u5BFC\u8BED\u4E0D\u4E00\u81F4`
        });
      }
      continue;
    }
    const normalized = { roleId, version, guidance };
    seen.set(key, normalized);
    roles.push(normalized);
  }
  roles.sort(compareRoles);
  return { roles, differences };
}
function extractHop(value) {
  if (value === void 0 || value === null) return { missing: true, rolesRaw: [] };
  if (Array.isArray(value)) return { missing: false, rolesRaw: value };
  if (typeof value !== "object") return { missing: true, rolesRaw: [] };
  const record = value;
  let declaredDigest = typeof record.guidanceDigest === "string" && record.guidanceDigest.trim() !== "" ? record.guidanceDigest : void 0;
  let list;
  if (Array.isArray(record.roles)) list = record.roles;
  else if (Array.isArray(record.clinicalRoles)) list = record.clinicalRoles;
  else if (record.clinicalRoles && typeof record.clinicalRoles === "object") {
    const inner = record.clinicalRoles;
    if (Array.isArray(inner.roles)) {
      list = inner.roles;
      if (declaredDigest === void 0 && typeof inner.guidanceDigest === "string" && inner.guidanceDigest.trim() !== "") {
        declaredDigest = inner.guidanceDigest;
      }
    }
  }
  if (!list) return { missing: true, rolesRaw: [] };
  return { missing: false, rolesRaw: list, ...declaredDigest !== void 0 ? { declaredDigest } : {} };
}
function computeGuidanceDigest(roles) {
  if (!Array.isArray(roles) || roles.length === 0) throw new Error(GUIDANCE_SNAPSHOT_MISMATCH);
  const normalized = normalizeRoles(roles, "manifest");
  if (normalized.differences.length > 0 || normalized.roles.length === 0) {
    throw new Error(GUIDANCE_SNAPSHOT_MISMATCH);
  }
  return digestRoles(normalized.roles);
}
function guidanceStrictEnabled(env = process.env) {
  const raw = env[GUIDANCE_DIGEST_STRICT_ENV];
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true";
}
function normalizeRefs(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.roles) ? raw.roles : [];
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of list) {
    if (typeof item === "string" && item.trim() !== "") {
      const key2 = `${item}@`;
      if (seen.has(key2)) continue;
      seen.add(key2);
      refs.push({ roleId: item });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item;
    const roleId = typeof record.roleId === "string" ? record.roleId : typeof record.id === "string" ? record.id : void 0;
    if (!roleId || roleId.trim() === "") continue;
    const version = typeof record.version === "string" && record.version.trim() !== "" ? record.version : void 0;
    const key = `${roleId}@${version ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ roleId, ...version !== void 0 ? { version } : {} });
  }
  refs.sort((left, right) => compareCodeUnits(left.roleId, right.roleId) || compareCodeUnits(left.version ?? "", right.version ?? ""));
  return refs;
}
function compareRequiredVsActual(input) {
  const requiredRoles = normalizeRefs(input.requiredRoles);
  const actualRoles = normalizeRefs(input.actualRoles);
  const actualByExactKey = /* @__PURE__ */ new Map();
  const actualById = /* @__PURE__ */ new Map();
  for (const actual of actualRoles) {
    actualByExactKey.set(`${actual.roleId}@${actual.version ?? ""}`, actual);
    const existing = actualById.get(actual.roleId);
    if (existing) existing.push(actual);
    else actualById.set(actual.roleId, [actual]);
  }
  const missingActual = [];
  const versionMismatch = [];
  const versionMismatchIds = /* @__PURE__ */ new Set();
  const matchedActualKeys = /* @__PURE__ */ new Set();
  for (const required of requiredRoles) {
    const exactKey = `${required.roleId}@${required.version ?? ""}`;
    if (actualByExactKey.has(exactKey)) {
      matchedActualKeys.add(exactKey);
      continue;
    }
    const sameRole = actualById.get(required.roleId);
    if (sameRole && sameRole.length > 0) {
      versionMismatchIds.add(required.roleId);
      versionMismatch.push({
        roleId: required.roleId,
        ...required.version !== void 0 ? { requiredVersion: required.version } : {},
        ...sameRole[0].version !== void 0 ? { actualVersion: sameRole[0].version } : {}
      });
      continue;
    }
    missingActual.push(required);
  }
  const requiredKeys = new Set(requiredRoles.map((role) => `${role.roleId}@${role.version ?? ""}`));
  const extraActual = actualRoles.filter((actual) => {
    const key = `${actual.roleId}@${actual.version ?? ""}`;
    if (requiredKeys.has(key) || matchedActualKeys.has(key)) return false;
    return !versionMismatchIds.has(actual.roleId);
  });
  return {
    ok: missingActual.length === 0 && versionMismatch.length === 0,
    requiredRoles,
    actualRoles,
    missingActual,
    extraActual,
    versionMismatch
  };
}
function verifyGuidanceChain(input) {
  const strict = input.strict ?? guidanceStrictEnabled(input.env ?? process.env);
  const differences = [];
  const hops = [
    ["manifest", input.manifest],
    ["deploymentRoles", input.deploymentRoles],
    ["releaseRoles", input.releaseRoles],
    ["planRoles", input.planRoles],
    ["workerRoles", input.workerRoles]
  ];
  let referenceRoles;
  let referenceDigest;
  for (const [hop, rawHop] of hops) {
    const extracted = extractHop(rawHop);
    if (extracted.missing) {
      differences.push({ atHop: hop, reason: "HOP_MISSING", message: `${hop} \u89D2\u8272\u6E05\u5355\u7F3A\u5931` });
      continue;
    }
    const normalized = normalizeRoles(extracted.rolesRaw, hop);
    differences.push(...normalized.differences);
    if (normalized.roles.length === 0) {
      differences.push({ atHop: hop, reason: "HOP_MISSING", message: `${hop} \u89D2\u8272\u6E05\u5355\u4E3A\u7A7A` });
      continue;
    }
    if (hop === "manifest") {
      referenceRoles = normalized.roles;
      referenceDigest = digestRoles(normalized.roles);
      if (extracted.declaredDigest !== void 0 && extracted.declaredDigest !== referenceDigest) {
        differences.push({
          atHop: "manifest",
          reason: "DECLARED_DIGEST_MISMATCH",
          expectedDigest: referenceDigest,
          actualDigest: extracted.declaredDigest,
          message: "manifest \u58F0\u660E\u7684\u6307\u5F15\u6458\u8981\u4E0E\u89D2\u8272\u6E05\u5355\u4E0D\u4E00\u81F4"
        });
      }
      continue;
    }
    if (referenceRoles === void 0 || referenceDigest === void 0) {
      const hopDigest2 = digestRoles(normalized.roles);
      if (extracted.declaredDigest !== void 0 && extracted.declaredDigest !== hopDigest2) {
        differences.push({
          atHop: hop,
          reason: "DECLARED_DIGEST_MISMATCH",
          expectedDigest: hopDigest2,
          actualDigest: extracted.declaredDigest,
          message: `${hop} \u58F0\u660E\u7684\u6307\u5F15\u6458\u8981\u4E0E\u89D2\u8272\u6E05\u5355\u4E0D\u4E00\u81F4`
        });
      }
      continue;
    }
    const hopMap = new Map(normalized.roles.map((role) => [roleKey(role), role]));
    const referenceMap = new Map(referenceRoles.map((role) => [roleKey(role), role]));
    for (const reference of referenceRoles) {
      const key = roleKey(reference);
      const hopRole = hopMap.get(key);
      if (!hopRole) {
        differences.push({
          atHop: hop,
          reason: "ROLE_MISSING",
          roleId: reference.roleId,
          version: reference.version,
          message: `${hop} \u7F3A\u5C11\u89D2\u8272 ${key}`
        });
        continue;
      }
      if (hopRole.guidance !== reference.guidance) {
        differences.push({
          atHop: hop,
          reason: "ROLE_CHANGED",
          roleId: reference.roleId,
          version: reference.version,
          message: `${hop} \u89D2\u8272 ${key} \u6307\u5BFC\u8BED\u4E0E manifest \u4E0D\u4E00\u81F4`
        });
      }
    }
    for (const role of normalized.roles) {
      if (!referenceMap.has(roleKey(role))) {
        differences.push({
          atHop: hop,
          reason: "ROLE_EXTRA",
          roleId: role.roleId,
          version: role.version,
          message: `${hop} \u51FA\u73B0 manifest \u672A\u58F0\u660E\u7684\u89D2\u8272 ${roleKey(role)}`
        });
      }
    }
    const hopDigest = digestRoles(normalized.roles);
    if (hopDigest !== referenceDigest) {
      differences.push({
        atHop: hop,
        reason: "DIGEST_MISMATCH",
        expectedDigest: referenceDigest,
        actualDigest: hopDigest,
        message: `${hop} \u89D2\u8272\u6307\u5F15\u6458\u8981\u4E0E manifest \u4E0D\u4E00\u81F4`
      });
    }
    if (extracted.declaredDigest !== void 0 && extracted.declaredDigest !== referenceDigest) {
      differences.push({
        atHop: hop,
        reason: "DECLARED_DIGEST_MISMATCH",
        expectedDigest: referenceDigest,
        actualDigest: extracted.declaredDigest,
        message: `${hop} \u58F0\u660E\u7684\u6307\u5F15\u6458\u8981\u4E0E manifest \u4E0D\u4E00\u81F4`
      });
    }
  }
  if (input.requiredRoles !== void 0 || input.actualRoles !== void 0) {
    const comparison = compareRequiredVsActual({
      requiredRoles: input.requiredRoles ?? [],
      actualRoles: input.actualRoles ?? []
    });
    for (const ref of comparison.missingActual) {
      differences.push({
        atHop: "requiredVsActual",
        reason: "REQUIRED_ROLE_NOT_ACTUAL",
        roleId: ref.roleId,
        ...ref.version !== void 0 ? { version: ref.version } : {},
        message: `\u8981\u6C42\u89D2\u8272 ${ref.roleId}${ref.version !== void 0 ? `@${ref.version}` : ""} \u672A\u5B9E\u9645\u51FA\u573A`
      });
    }
    for (const mismatch of comparison.versionMismatch) {
      differences.push({
        atHop: "requiredVsActual",
        reason: "REQUIRED_VERSION_MISMATCH",
        roleId: mismatch.roleId,
        ...mismatch.requiredVersion !== void 0 ? { version: mismatch.requiredVersion } : {},
        message: `\u8981\u6C42\u89D2\u8272 ${mismatch.roleId} \u7248\u672C ${mismatch.requiredVersion ?? "-"} \u4E0E\u5B9E\u9645\u51FA\u573A\u7248\u672C ${mismatch.actualVersion ?? "-"} \u4E0D\u4E00\u81F4`
      });
    }
  }
  if (differences.length === 0) {
    return {
      ok: true,
      strict,
      ...referenceDigest !== void 0 ? { digest: referenceDigest } : {},
      differences: []
    };
  }
  if (!strict) {
    return { ok: true, strict: false, differences };
  }
  const first = differences[0];
  return {
    ok: false,
    strict: true,
    code: GUIDANCE_SNAPSHOT_MISMATCH,
    atHop: first.atHop,
    details: first,
    differences
  };
}

// src/decision/decision-policy.ts
var DecisionPolicyError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var POLICY_SCHEMA = "dsh.decision-policy/1";
var POLICY_KEYS = /* @__PURE__ */ new Set(["schema", "version", "entries"]);
var RULE_KEYS = /* @__PURE__ */ new Set(["scenarioId", "roleId", "action", "level", "rationale"]);
var WILDCARD = "*";
var LEVELS = ["A0", "A1", "A2", "A3"];
var identifier2 = (value) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
var invalid = (detail) => new DecisionPolicyError("DECISION_POLICY_INVALID", detail);
var isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var ruleKey = (rule) => `${rule.scenarioId}|${rule.roleId}|${rule.action}`;
var assertClosedKeys = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${label} \u542B\u672A\u77E5\u952E ${key}`);
  }
};
var parseLevel = (value, label) => {
  const level = LEVELS.find((candidate) => candidate === value);
  if (level === void 0) throw invalid(`${label} \u6863\u4F4D\u975E\u6CD5: ${String(value)}`);
  return level;
};
var parseScenarioRef = (value, label) => {
  if (typeof value !== "string" || value !== WILDCARD && !identifier2(value)) {
    throw invalid(`${label} \u975E\u6CD5: ${String(value)}`);
  }
  return value;
};
var parseRule = (value, index) => {
  if (!isPlainObject(value)) throw invalid(`entries[${index}] \u4E0D\u662F\u5BF9\u8C61`);
  assertClosedKeys(value, RULE_KEYS, `entries[${index}]`);
  const action = value.action;
  if (typeof action !== "string" || !identifier2(action)) throw invalid(`entries[${index}].action \u975E\u6CD5: ${String(action)}`);
  const rationale = value.rationale;
  if (typeof rationale !== "string" || !rationale.trim()) throw invalid(`entries[${index}].rationale \u5FC5\u987B\u662F\u975E\u7A7A\u6587\u6848`);
  return {
    scenarioId: parseScenarioRef(value.scenarioId, `entries[${index}].scenarioId`),
    roleId: parseScenarioRef(value.roleId, `entries[${index}].roleId`),
    action,
    level: parseLevel(value.level, `entries[${index}]`),
    rationale
  };
};
function parseDecisionPolicy(value) {
  if (!isPlainObject(value)) throw invalid("\u7B56\u7565\u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys(value, POLICY_KEYS, "\u7B56\u7565");
  if (value.schema !== POLICY_SCHEMA) throw invalid(`schema \u5FC5\u987B\u662F ${POLICY_SCHEMA}`);
  const version = value.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw invalid(`version \u5FC5\u987B\u662F\u6B63\u6574\u6570: ${String(version)}`);
  }
  const rawEntries = Array.isArray(value.entries) ? value.entries : void 0;
  if (rawEntries === void 0) throw invalid("entries \u5FC5\u987B\u662F\u6570\u7EC4");
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  for (let index = 0; index < rawEntries.length; index += 1) {
    const rule = parseRule(rawEntries[index], index);
    const key = ruleKey(rule);
    if (seen.has(key)) throw invalid(`\u91CD\u590D\u89C4\u5219 ${key}`);
    seen.add(key);
    entries.push(rule);
  }
  return { schema: POLICY_SCHEMA, version, entries };
}
function lookupRule(policy, query) {
  let best;
  let bestScore = -1;
  for (const rule of policy.entries) {
    if (rule.action !== query.action) continue;
    const scenarioExact = rule.scenarioId === query.scenarioId;
    const roleExact = rule.roleId === query.roleId;
    if (!scenarioExact && rule.scenarioId !== WILDCARD) continue;
    if (!roleExact && rule.roleId !== WILDCARD) continue;
    const score = (scenarioExact ? 2 : 0) + (roleExact ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  return best;
}
function diffDecisionPolicies(before, after) {
  const beforeByKey = new Map(before.entries.map((rule) => [ruleKey(rule), rule]));
  const afterByKey = new Map(after.entries.map((rule) => [ruleKey(rule), rule]));
  const byRuleKey = (left, right) => ruleKey(left).localeCompare(ruleKey(right));
  const added = after.entries.filter((rule) => !beforeByKey.has(ruleKey(rule))).sort(byRuleKey);
  const removed = before.entries.filter((rule) => !afterByKey.has(ruleKey(rule))).sort(byRuleKey);
  const changed = [];
  for (const [key, afterRule] of afterByKey) {
    const beforeRule = beforeByKey.get(key);
    if (beforeRule === void 0) continue;
    if (beforeRule.level !== afterRule.level || beforeRule.rationale !== afterRule.rationale) {
      changed.push({ key, before: beforeRule, after: afterRule });
    }
  }
  changed.sort((left, right) => left.key.localeCompare(right.key));
  return { added, removed, changed };
}

// src/decision/conservative-defaults.ts
var GLOBAL_CONSERVATIVE_DEFAULT = "A1";
var NO_CONSERVATIVE_DEFAULT_SITUATIONS = {
  release_conclusion_gap: {
    zh: "\u5B58\u5728\u4F1A\u6539\u53D8\u653E\u884C\u7ED3\u8BBA\u7684\u7F3A\u53E3\uFF0C\u4E0D\u5F97\u4EE5\u4FDD\u5B88\u9ED8\u8BA4\u653E\u884C\uFF0C\u987B\u4EBA\u5DE5\u590D\u6838\u3002",
    en: "A gap that could change the release conclusion exists; the conservative default must not be used to release."
  },
  low_confidence_profile_value: {
    zh: "\u9879\u76EE\u6863\u6848\u503C\u4E3A\u4F4E\u7F6E\u4FE1\u6570\u636E\uFF0C\u4E0D\u5F97\u4EE5\u4FDD\u5B88\u9ED8\u8BA4\u91C7\u4FE1\u3002",
    en: "The project profile value is low-confidence; the conservative default must not be relied on."
  },
  outbound_send: {
    zh: "\u6D89\u53CA\u5BF9\u5916\u53D1\u9001\uFF0C\u4E0D\u5F97\u4EE5\u4FDD\u5B88\u9ED8\u8BA4\u653E\u884C\u3002",
    en: "This involves an outbound send; the conservative default must not be used to release."
  },
  regulated_record_write: {
    zh: "\u6D89\u53CA\u5199\u5165\u53D7\u76D1\u7BA1\u8BB0\u5F55\uFF0C\u4E0D\u5F97\u4EE5\u4FDD\u5B88\u9ED8\u8BA4\u653E\u884C\u3002",
    en: "This involves writing regulated records; the conservative default must not be used to release."
  }
};
var GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION = {
  zh: "\u672A\u547D\u4E2D\u7B56\u7565\u89C4\u5219\uFF0C\u56DE\u9000\u5168\u5C40\u4FDD\u5B88\u9ED8\u8BA4 A1\uFF1A\u5177\u540D\u5F85\u6279\uFF0C\u987B\u4EBA\u5DE5\u6279\u51C6\u540E\u6267\u884C\u3002",
  en: "No policy rule matched; falling back to the global conservative default A1 (named pending approval)."
};
var situationAnnotations = new Map(
  Object.entries(NO_CONSERVATIVE_DEFAULT_SITUATIONS)
);
function matchNoConservativeDefaultSituation(situations) {
  for (const situation of situations) {
    if (situationAnnotations.has(situation)) return situation;
  }
  return void 0;
}
function resolveScenarioDefault(scenario) {
  const declared = scenario?.defaultAutonomy;
  if (declared !== void 0) return { level: declared };
  return { level: GLOBAL_CONSERVATIVE_DEFAULT, annotation: GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION };
}

// src/decision/four-questions.ts
var LEVEL_ORDER = ["A0", "A1", "A2", "A3"];
var capLevel = (level, ceiling) => LEVEL_ORDER.indexOf(level) <= LEVEL_ORDER.indexOf(ceiling) ? level : ceiling;
var recordOf = (resolved, rejected2, reason, basis) => ({
  level: resolved.level,
  rejected: rejected2,
  ...reason !== void 0 ? { reason } : {},
  basis,
  conservativeDefault: resolved.conservativeDefault,
  ...resolved.policyVersion !== void 0 ? { policyVersion: resolved.policyVersion } : {},
  ...resolved.scenarioDefaultAnnotation !== void 0 ? { scenarioDefaultAnnotation: resolved.scenarioDefaultAnnotation } : {}
});
var forbiddenDecision = (input) => {
  if (!input.catalog.forbidden.includes(input.action)) return void 0;
  return recordOf(
    { level: "A0", conservativeDefault: false, policyVersion: input.policy?.version },
    true,
    "ACTION_FORBIDDEN",
    ["ACTION_FORBIDDEN"]
  );
};
var applyIrreversibilityAndApproval = (input, state) => {
  if (input.catalog.irreversibleRequiringSignoff.includes(input.action)) {
    state.ceiling = capLevel(state.ceiling, "A1");
    state.basis.push("IRREVERSIBLE_REQUIRES_SIGNOFF");
  }
  if (!input.catalog.approved.includes(input.action)) {
    return recordOf(
      { level: "A0", conservativeDefault: false, policyVersion: input.policy?.version },
      true,
      "ACTION_NOT_APPROVED",
      [...state.basis, "ACTION_NOT_APPROVED"]
    );
  }
  return void 0;
};
var applyHumanAccountability = (input, state) => {
  if (input.catalog.humanAccountability.includes(input.action)) {
    state.ceiling = capLevel(state.ceiling, "A1");
    state.basis.push("HUMAN_ACCOUNTABILITY_REQUIRED");
  }
};
var applyIndependentEvidence = (input, state) => {
  if (!input.independentEvidence) {
    state.ceiling = capLevel(state.ceiling, "A1");
    state.basis.push("INDEPENDENT_EVIDENCE_MISSING");
  }
};
var resolveLevel = (input, state) => {
  const policy = input.policy;
  const rule = policy !== void 0 ? lookupRule(policy, { scenarioId: input.scenario?.id ?? "*", roleId: input.roleId ?? "*", action: input.action }) : void 0;
  if (policy === void 0 || rule === void 0) {
    const fallback = resolveScenarioDefault(input.scenario);
    return {
      level: capLevel(fallback.level, state.ceiling),
      conservativeDefault: true,
      policyVersion: policy?.version,
      scenarioDefaultAnnotation: fallback.annotation
    };
  }
  return { level: capLevel(rule.level, state.ceiling), conservativeDefault: false, policyVersion: policy.version };
};
var conservativeDefaultRejection = (input, resolved, basis) => {
  const situation = matchNoConservativeDefaultSituation(input.uncertainSituations);
  if (situation === void 0) return void 0;
  return recordOf(resolved, true, "CONSERVATIVE_DEFAULT_NOT_ALLOWED", [...basis, situation]);
};
function decideAutonomy(input) {
  const forbidden = forbiddenDecision(input);
  if (forbidden) return forbidden;
  const state = { ceiling: "A3", basis: [] };
  const approvalRejection = applyIrreversibilityAndApproval(input, state);
  if (approvalRejection) return approvalRejection;
  applyHumanAccountability(input, state);
  applyIndependentEvidence(input, state);
  const resolved = resolveLevel(input, state);
  const blocked = conservativeDefaultRejection(input, resolved, state.basis);
  if (blocked) return blocked;
  return recordOf(resolved, false, void 0, state.basis);
}

// src/decision/decision-package.ts
var EVIDENCE_REF_PATTERN = /^(?:knowledge:[^@\s]+@[1-9]\d*|artifact:[A-Za-z0-9]+|run:[^/\s]+\/\S+)$/;
var DEFAULT_DECISION_ACTION = "view-evidence";
var DECISION_PACKAGE_ERROR_CODES = [
  "OPTIONS_EMPTY",
  "COUNTER_EVIDENCE_REQUIRED",
  "EVIDENCE_REF_INVALID",
  "RECOMMENDATION_NOT_OPTION",
  "REJECTED_OPTION_UNKNOWN",
  "VALIDITY_INVALID",
  "DECISION_WAIT_POLICY_INVALID",
  "DECISION_PACKAGE_EXPIRED",
  "DECISION_PACKAGE_CLOSED",
  "DECISION_ACTOR_NOT_ROUTED"
];
var DecisionPackageError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var toEpochMs = (value) => {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new DecisionPackageError("VALIDITY_INVALID", `\u65E0\u6CD5\u89E3\u6790\u7684\u65F6\u95F4\u503C: ${String(value)}`);
  return ms;
};
var reachedValidUntil = (pkg, now) => toEpochMs(now) >= toEpochMs(pkg.validUntil);
var evidenceRefsLocatable = (refs) => refs.every((evidence) => EVIDENCE_REF_PATTERN.test(evidence.ref));
var waitPolicyValid = (policy) => policy.levelTimeoutSeconds.length > 0 && policy.levelTimeoutSeconds.every((seconds) => typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0);
function buildDecisionPackage(input) {
  if (input.options.length === 0) throw new DecisionPackageError("OPTIONS_EMPTY", "\u51B3\u5B9A\u5305\u81F3\u5C11\u8981\u6709\u4E00\u4E2A\u53EF\u9009\u65B9\u6848");
  if (input.counterEvidence.length === 0) throw new DecisionPackageError("COUNTER_EVIDENCE_REQUIRED", "\u7F3A\u53CD\u65B9\u8BC1\u636E\u7684\u51B3\u5B9A\u5305\u4E0D\u80FD\u63D0\u4EA4");
  if (!evidenceRefsLocatable(input.evidence) || !evidenceRefsLocatable(input.counterEvidence)) {
    throw new DecisionPackageError("EVIDENCE_REF_INVALID", "\u8BC1\u636E\u5F15\u7528\u5FC5\u987B\u662F knowledge/artifact/run \u53EF\u5B9A\u4F4D\u683C\u5F0F");
  }
  if (!input.options.some((option) => option.id === input.recommendation)) {
    throw new DecisionPackageError("RECOMMENDATION_NOT_OPTION", "\u63A8\u8350\u7ED3\u8BBA\u5FC5\u987B\u662F\u53EF\u9009\u65B9\u6848\u4E4B\u4E00");
  }
  if (input.rejectedOptions.some((rejected2) => !input.options.some((option) => option.id === rejected2))) {
    throw new DecisionPackageError("REJECTED_OPTION_UNKNOWN", "\u88AB\u5426\u65B9\u6848\u5FC5\u987B\u51FA\u73B0\u5728\u53EF\u9009\u65B9\u6848\u91CC");
  }
  if (toEpochMs(input.validUntil) <= toEpochMs(input.createdAt)) {
    throw new DecisionPackageError("VALIDITY_INVALID", "\u6709\u6548\u671F\u5FC5\u987B\u665A\u4E8E\u521B\u5EFA\u65F6\u95F4");
  }
  if (!waitPolicyValid(input.waitPolicy)) {
    throw new DecisionPackageError("DECISION_WAIT_POLICY_INVALID", "\u5404\u7EA7\u7B49\u5F85\u8D85\u65F6\u5FC5\u987B\u662F\u6709\u9650\u6B63\u6570\u79D2");
  }
  return {
    packageId: input.packageId,
    subject: input.subject,
    scenarioId: input.scenarioId,
    evidence: input.evidence.map((evidence) => ({ ...evidence })),
    options: input.options.map((option) => ({ ...option })),
    recommendation: input.recommendation,
    counterEvidence: input.counterEvidence.map((evidence) => ({ ...evidence })),
    rejectedOptions: [...input.rejectedOptions],
    validUntil: input.validUntil,
    waitPolicy: { levelTimeoutSeconds: [...input.waitPolicy.levelTimeoutSeconds], onExpiry: input.waitPolicy.onExpiry },
    status: "PENDING",
    routing: {
      postId: input.routing.postId,
      level: 0,
      assignees: [...input.routing.assignees],
      escalatedAt: [input.createdAt]
    },
    defaultAction: DEFAULT_DECISION_ACTION,
    createdAt: input.createdAt
  };
}
function decidePackage(pkg, input) {
  if (pkg.status === "EXPIRED" || reachedValidUntil(pkg, input.at)) {
    throw new DecisionPackageError("DECISION_PACKAGE_EXPIRED", "\u5DF2\u5230\u671F\u7684\u51B3\u5B9A\u5305\u4E0D\u80FD\u518D\u51B3\u5B9A");
  }
  if (pkg.status !== "PENDING" && pkg.status !== "ESCALATED") {
    throw new DecisionPackageError("DECISION_PACKAGE_CLOSED", "\u51B3\u5B9A\u5305\u5DF2\u5173\u95ED\uFF0C\u4E0D\u80FD\u51B3\u5B9A");
  }
  if (!pkg.routing.assignees.includes(input.actor)) {
    throw new DecisionPackageError("DECISION_ACTOR_NOT_ROUTED", "\u51B3\u5B9A\u4EBA\u4E0D\u5728\u5F53\u524D\u8DEF\u7531\u5904\u7406\u4EBA\u4E2D");
  }
  return {
    ...pkg,
    status: "DECIDED",
    decision: { outcome: input.outcome, actor: input.actor, note: input.note, at: input.at, level: pkg.routing.level }
  };
}
function withdrawPackage(pkg, input) {
  if (pkg.status === "EXPIRED" || reachedValidUntil(pkg, input.at)) {
    throw new DecisionPackageError("DECISION_PACKAGE_EXPIRED", "\u5DF2\u5230\u671F\u7684\u51B3\u5B9A\u5305\u4E0D\u80FD\u518D\u64A4\u56DE");
  }
  if (pkg.status !== "PENDING" && pkg.status !== "ESCALATED") {
    throw new DecisionPackageError("DECISION_PACKAGE_CLOSED", "\u51B3\u5B9A\u5305\u5DF2\u5173\u95ED\uFF0C\u4E0D\u80FD\u64A4\u56DE");
  }
  return { ...pkg, status: "WITHDRAWN" };
}
function expiryDisposition(pkg) {
  if (pkg.status !== "EXPIRED") return void 0;
  return pkg.waitPolicy.onExpiry === "hold" ? "HELD_NOT_RELEASED" : "REJECTED";
}

// src/decision/decision-routing.ts
var ESCALATION_POSTS = ["post", "project-owner", "platform-owner"];
var resolveAtLevel = (level, declaredPostId, input) => {
  const postId = level === 0 ? declaredPostId : ESCALATION_POSTS[level];
  if (postId === void 0) return { ok: false, code: "NO_QUALIFIED_ROUTE", level };
  const entry = input.directory.find((candidate) => candidate.postId === postId);
  if (entry !== void 0 && entry.transitional && entry.expiresAt !== void 0 && toEpochMs(entry.expiresAt) <= toEpochMs(input.now)) {
    return { ok: false, code: "ROUTE_MANUAL_DISPATCH", reason: "TRANSITIONAL_MAPPING_EXPIRED" };
  }
  const members = new Set(input.projectMembers);
  const assignees = (entry?.holders ?? []).filter((holder) => members.has(holder));
  if (assignees.length === 0) return { ok: false, code: "NO_QUALIFIED_ROUTE", level };
  return { ok: true, level, postId, assignees };
};
function resolveRoute(pkg, input) {
  return resolveAtLevel(pkg.routing.level, pkg.routing.postId, input);
}
var expirePackage = (pkg) => ({ ...pkg, status: "EXPIRED", routing: { ...pkg.routing, assignees: [] } });
var reachedValidUntil2 = (pkg, now) => toEpochMs(now) >= toEpochMs(pkg.validUntil);
function escalatePackage(pkg, input) {
  for (let level = pkg.routing.level + 1; level < ESCALATION_POSTS.length; level += 1) {
    const resolution = resolveAtLevel(level, pkg.routing.postId, input);
    if (resolution.ok) {
      return {
        ...pkg,
        status: "ESCALATED",
        routing: {
          ...pkg.routing,
          level,
          assignees: [...resolution.assignees],
          escalatedAt: [...pkg.routing.escalatedAt, input.now]
        }
      };
    }
    if (resolution.code === "ROUTE_MANUAL_DISPATCH") return expirePackage(pkg);
  }
  return resolveAtLevel(pkg.routing.level, pkg.routing.postId, input).ok ? { ...pkg } : expirePackage(pkg);
}
function advancePackage(pkg, input) {
  if (pkg.status === "DECIDED" || pkg.status === "EXPIRED" || pkg.status === "WITHDRAWN") return { ...pkg };
  if (reachedValidUntil2(pkg, input.now)) return expirePackage(pkg);
  const timeouts = pkg.waitPolicy.levelTimeoutSeconds;
  const timeoutSeconds = timeouts[pkg.routing.level] ?? timeouts[timeouts.length - 1];
  const waitStartedAt = pkg.routing.escalatedAt[pkg.routing.level] ?? pkg.createdAt;
  if (timeoutSeconds !== void 0 && toEpochMs(input.now) >= toEpochMs(waitStartedAt) + timeoutSeconds * 1e3) {
    return escalatePackage(pkg, input);
  }
  return { ...pkg };
}
function reassignManual(pkg, input) {
  if (pkg.status === "EXPIRED" || reachedValidUntil2(pkg, input.at)) {
    throw new DecisionPackageError("DECISION_PACKAGE_EXPIRED", "\u5DF2\u5230\u671F\u7684\u51B3\u5B9A\u5305\u4E0D\u80FD\u518D\u4EBA\u5DE5\u5206\u6D3E");
  }
  if (pkg.status !== "PENDING" && pkg.status !== "ESCALATED") {
    throw new DecisionPackageError("DECISION_PACKAGE_CLOSED", "\u51B3\u5B9A\u5305\u5DF2\u5173\u95ED\uFF0C\u4E0D\u80FD\u4EBA\u5DE5\u5206\u6D3E");
  }
  const level = pkg.routing.level;
  const escalatedAt = [...pkg.routing.escalatedAt];
  escalatedAt[level] = input.at;
  return {
    ...pkg,
    status: "PENDING",
    routing: {
      ...pkg.routing,
      assignees: [input.assignee],
      escalatedAt,
      manualDispatch: { actor: input.actor, at: input.at, reason: "MANUAL_DISPATCH" }
    }
  };
}

// src/decision/global-stop.ts
var GlobalStopError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
function initialGlobalStop() {
  return { active: false, epoch: 0 };
}
function triggerGlobalStop(state, input) {
  if (state.active) throw new GlobalStopError("GLOBAL_STOP_ALREADY_ACTIVE", "\u5168\u5C40\u505C\u6B62\u5DF2\u6FC0\u6D3B\uFF0C\u4E0D\u80FD\u91CD\u590D\u89E6\u53D1");
  const next = {
    active: true,
    epoch: state.epoch + 1,
    triggeredBy: input.actor,
    triggeredAt: input.at
  };
  return { state: next, event: { type: "GLOBAL_STOP_TRIGGERED", actor: input.actor, at: input.at, epoch: next.epoch } };
}
function releaseGlobalStop(state, input) {
  if (!state.active) throw new GlobalStopError("GLOBAL_STOP_NOT_ACTIVE", "\u5168\u5C40\u505C\u6B62\u672A\u6FC0\u6D3B\uFF0C\u4E0D\u80FD\u89E3\u9664");
  const confirmationBy = input.confirmationBy.trim();
  if (confirmationBy === "" || confirmationBy === input.actor) {
    throw new GlobalStopError("GLOBAL_STOP_RELEASE_UNCONFIRMED", "\u89E3\u9664\u5168\u5C40\u505C\u6B62\u9700\u8981\u7B2C\u4E8C\u4EBA\u786E\u8BA4");
  }
  const next = {
    active: false,
    epoch: state.epoch + 1,
    triggeredBy: state.triggeredBy,
    triggeredAt: state.triggeredAt,
    releasedBy: input.actor,
    releasedAt: input.at,
    confirmationBy
  };
  return {
    state: next,
    event: { type: "GLOBAL_STOP_RELEASED", actor: input.actor, at: input.at, epoch: next.epoch, confirmationBy }
  };
}
function stopAdjustedLevel(state, record) {
  if (!state.active) return record;
  const basis = record.basis.includes("GLOBAL_STOP") ? [...record.basis] : [...record.basis, "GLOBAL_STOP"];
  return { ...record, level: "A1", basis };
}
function assertDispatchAllowed(state) {
  if (state.active) throw new GlobalStopError("GLOBAL_STOP_DISPATCH_BLOCKED", "\u5168\u5C40\u505C\u6B62\u6FC0\u6D3B\u671F\u95F4\u7981\u6B62\u65B0\u6D3E\u53D1");
}

// src/decision/autonomy-audit.ts
var AUTONOMY_AUDIT_TYPES = [
  "AUTO_RELEASE",
  "AUTO_ACTIVATION",
  "AUTO_UPGRADE",
  "AUTO_DOWNGRADE",
  "AUTO_DISPOSITION",
  "DECISION_PACKAGE_OPENED",
  "DECISION_PACKAGE_DECIDED",
  "DECISION_PACKAGE_WITHDRAWN",
  "DECISION_PACKAGE_REASSIGNED",
  "DECISION_PACKAGE_ADVANCED",
  "DECISION_PACKAGE_EXPIRED",
  "GLOBAL_STOP_TRIGGERED",
  "GLOBAL_STOP_RELEASED"
];
var OPS_02_ELEMENTS = ["actor", "basis", "level", "outcome"];
var LEVELS2 = ["A0", "A1", "A2", "A3"];
var isPlainObject2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var readString = (container, key, required, problems) => {
  const field = container[key];
  if (field === void 0 || field === null) {
    if (required) problems.missing.push(key);
    return void 0;
  }
  if (typeof field !== "string") {
    problems.invalid.push(key);
    return void 0;
  }
  return field;
};
var readEnum = (container, key, allowed, problems) => {
  const field = readString(container, key, true, problems);
  if (field === void 0) return void 0;
  const matched = allowed.find((candidate) => candidate === field);
  if (matched === void 0) {
    problems.invalid.push(key);
    return void 0;
  }
  return matched;
};
var readStringArray = (container, key, problems) => {
  const field = container[key];
  if (field === void 0 || field === null) {
    problems.missing.push(key);
    return void 0;
  }
  if (!Array.isArray(field) || !field.every((item) => typeof item === "string")) {
    problems.invalid.push(key);
    return void 0;
  }
  return field;
};
var readEpoch = (container, key, problems) => {
  const field = container[key];
  if (field === void 0 || field === null) {
    problems.missing.push(key);
    return void 0;
  }
  if (typeof field !== "number" || !Number.isInteger(field) || field < 0) {
    problems.invalid.push(key);
    return void 0;
  }
  return field;
};
var readOptionalNumber = (container, key, problems) => {
  const field = container[key];
  if (field === void 0) return void 0;
  if (typeof field !== "number") {
    problems.invalid.push(key);
    return void 0;
  }
  return field;
};
var readObject = (container, key, problems) => {
  const field = container[key];
  if (field === void 0 || field === null) {
    problems.missing.push(key);
    return void 0;
  }
  if (!isPlainObject2(field)) {
    problems.invalid.push(key);
    return void 0;
  }
  return field;
};
function validateAutonomyAuditEvent(value) {
  const problems = { missing: [], invalid: [] };
  if (!isPlainObject2(value)) return { ok: false, missing: ["event"], invalid: [] };
  const type = readEnum(value, "type", AUTONOMY_AUDIT_TYPES, problems);
  const tenantId = readString(value, "tenantId", true, problems);
  const region = readString(value, "region", false, problems);
  const actor = readString(value, "actor", true, problems);
  const assertionDigest = readString(value, "assertionDigest", true, problems);
  const role = readString(value, "role", true, problems);
  const policyVersion = readOptionalNumber(value, "policyVersion", problems);
  const basis = readStringArray(value, "basis", problems);
  const level = readEnum(value, "level", LEVELS2, problems);
  const action = readString(value, "action", true, problems);
  const outcome = readString(value, "outcome", true, problems);
  const evidenceRefs = readStringArray(value, "evidenceRefs", problems);
  const traceId = readString(value, "traceId", true, problems);
  const at = readString(value, "at", true, problems);
  const epoch = readEpoch(value, "epoch", problems);
  const objectSource = readObject(value, "object", problems);
  const objectKind = objectSource === void 0 ? void 0 : readString(objectSource, "kind", true, problems);
  const objectId = objectSource === void 0 ? void 0 : readString(objectSource, "id", true, problems);
  const objectVersion = objectSource === void 0 ? void 0 : readString(objectSource, "version", true, problems);
  if (problems.missing.length > 0 || problems.invalid.length > 0 || type === void 0 || tenantId === void 0 || actor === void 0 || assertionDigest === void 0 || role === void 0 || level === void 0 || action === void 0 || outcome === void 0 || traceId === void 0 || at === void 0 || epoch === void 0 || basis === void 0 || basis.length === 0 || evidenceRefs === void 0 || objectKind === void 0 || objectId === void 0 || objectVersion === void 0) {
    if (basis !== void 0 && basis.length === 0 && !problems.invalid.includes("basis")) problems.invalid.push("basis");
    return { ok: false, missing: problems.missing, invalid: problems.invalid };
  }
  const object = { kind: objectKind, id: objectId, version: objectVersion };
  return {
    ok: true,
    event: {
      type,
      tenantId,
      ...region !== void 0 ? { region } : {},
      actor,
      assertionDigest,
      role,
      ...policyVersion !== void 0 ? { policyVersion } : {},
      basis,
      level,
      action,
      object,
      epoch,
      outcome,
      evidenceRefs,
      traceId,
      at
    }
  };
}
var elementPresent = (event, element) => {
  const field = event[element];
  if (Array.isArray(field)) return field.length > 0;
  return typeof field === "string" && field.length > 0;
};
function autonomyAuditCompleteness(events) {
  const incomplete = [];
  let complete = 0;
  for (const event of events) {
    const missing = OPS_02_ELEMENTS.filter((element) => !elementPresent(event, element));
    if (missing.length === 0) complete += 1;
    else incomplete.push({ traceId: event.traceId, missing });
  }
  const total = events.length;
  const ratio2 = total === 0 ? 1 : Math.round(complete / total * 1e4) / 1e4;
  return { total, complete, ratio: ratio2, incomplete };
}
var matchesQuery = (event, query) => (query.type === void 0 || event.type === query.type) && (query.tenantId === void 0 || event.tenantId === query.tenantId) && (query.region === void 0 || event.region === query.region) && (query.objectId === void 0 || event.object.id === query.objectId) && (query.traceId === void 0 || event.traceId === query.traceId) && (query.from === void 0 || event.at >= query.from) && (query.to === void 0 || event.at <= query.to);
var byAtThenTraceId = (a, b) => {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.traceId !== b.traceId) return a.traceId < b.traceId ? -1 : 1;
  return 0;
};
function selectAutonomyAuditEvents(events, query) {
  return [...events].filter((event) => matchesQuery(event, query)).sort(byAtThenTraceId);
}

// src/decision/spot-check.ts
import { createHash as createHash3 } from "node:crypto";
var HIGH_APPROVAL_RATE = 0.95;
var SHORT_REVIEW_MS = 12e4;
var SpotCheckError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isPlainObject3 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function parseSpotCheckPolicy(value) {
  if (!isPlainObject3(value) || typeof value["seed"] !== "string" || value["seed"].length === 0) {
    throw new SpotCheckError("SPOT_CHECK_SEED_MISSING", "\u62BD\u68C0\u7B56\u7565\u7F3A\u5C11\u975E\u7A7A seed");
  }
  const rawRates = value["rateByLevel"];
  if (rawRates !== void 0 && !isPlainObject3(rawRates)) {
    throw new SpotCheckError("SPOT_CHECK_RATE_INVALID", "\u62BD\u68C0\u6BD4\u4F8B\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  const rateByLevel = {};
  const source = rawRates === void 0 ? {} : rawRates;
  for (const level of ["A2", "A3"]) {
    const rate = source[level];
    if (rate === void 0) continue;
    if (typeof rate !== "number" || rate < 0 || rate > 1) {
      throw new SpotCheckError("SPOT_CHECK_RATE_INVALID", `\u6863\u4F4D ${level} \u7684\u62BD\u68C0\u6BD4\u4F8B\u5FC5\u987B\u662F 0 \u5230 1 \u7684\u6570`);
    }
    rateByLevel[level] = rate;
  }
  return { rateByLevel, seed: value["seed"] };
}
function spotHash(seed, decisionId) {
  const digest = createHash3("sha256").update(`${seed}
${decisionId}`, "utf8").digest();
  return digest.readUInt32BE(0) / 4294967296;
}
var rateFor = (policy, level) => level === "A2" ? policy.rateByLevel.A2 ?? 1 : policy.rateByLevel.A3 ?? 1;
var forcedReason = (candidate) => {
  if (candidate.approvedRate !== void 0 && candidate.approvedRate > HIGH_APPROVAL_RATE) return "HIGH_APPROVAL_RATE";
  if (candidate.reviewMillis !== void 0 && candidate.reviewMillis < SHORT_REVIEW_MS) return "SHORT_REVIEW";
  return void 0;
};
var byDecisionId = (a, b) => {
  if (a.decisionId !== b.decisionId) return a.decisionId < b.decisionId ? -1 : 1;
  return 0;
};
function selectForSpotCheck(candidates, policy) {
  const selected = [];
  const reasons = {};
  for (const candidate of candidates) {
    if (candidate.level !== "A2" && candidate.level !== "A3") continue;
    const reason = forcedReason(candidate) ?? (spotHash(policy.seed, candidate.decisionId) < rateFor(policy, candidate.level) ? "RANDOM" : void 0);
    if (reason === void 0) continue;
    selected.push(candidate);
    reasons[candidate.decisionId] = reason;
  }
  selected.sort(byDecisionId);
  return { selected, reasons };
}
function downgradeOneLevel(level) {
  const next = { A0: "A0", A1: "A0", A2: "A1", A3: "A2" };
  return next[level];
}
function planMisjudgment(input) {
  return {
    createA1Package: { subject: input.subject, evidenceRefs: [...input.evidenceRefs] },
    suspendDownstream: [...input.downstreamObjectIds],
    rollback: { decisionId: input.decisionId },
    downgrade: { roleId: input.roleId, scenarioId: input.scenarioId, from: input.level, to: downgradeOneLevel(input.level) },
    learningCase: { subject: input.subject, rootCause: input.rootCause, evidenceRefs: [...input.evidenceRefs] }
  };
}

// src/input-change/state.ts
var InputChangeError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var findInputGeneration = (state, generation) => state.generations.find((record) => record.generation === generation);
var copyInputChangeEvent = (event) => ({
  ...event,
  ...event.affectedStepIds ? { affectedStepIds: [...event.affectedStepIds] } : {},
  ...event.delivered ? { delivered: event.delivered.map((item) => ({ ...item })) } : {}
});
var freezeInputChangeEvent = (event) => {
  if (event.affectedStepIds) {
    Object.freeze(event.affectedStepIds);
  }
  if (event.delivered) {
    for (const item of event.delivered) Object.freeze(item);
    Object.freeze(event.delivered);
  }
  return Object.freeze(event);
};
var copyInputChangeState = (state) => ({
  ...state,
  generations: state.generations.map((record) => ({ ...record })),
  events: state.events.map(copyInputChangeEvent),
  pausedSteps: state.pausedSteps.map((step) => ({ ...step })),
  deliveredImpact: state.deliveredImpact.map((item) => ({ ...item }))
});
var freezeInputChangeState = (state) => {
  for (const record of state.generations) Object.freeze(record);
  Object.freeze(state.generations);
  for (const event of state.events) freezeInputChangeEvent(event);
  Object.freeze(state.events);
  for (const step of state.pausedSteps) Object.freeze(step);
  Object.freeze(state.pausedSteps);
  for (const item of state.deliveredImpact) Object.freeze(item);
  Object.freeze(state.deliveredImpact);
  Object.freeze(state);
  return state;
};
function recordInputSpend(state, amount) {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new InputChangeError("INPUT_CHANGE_SPEND_INVALID", String(amount));
  }
  return freezeInputChangeState({ ...copyInputChangeState(state), spentBudget: state.spentBudget + amount });
}
function openInputGeneration(input) {
  const state = {
    workId: input.workId,
    activeGeneration: 1,
    generations: [{
      generation: 1,
      baselineDigest: input.baselineDigest,
      state: "ACTIVE",
      createdAt: input.at
    }],
    events: [],
    lastEffectiveSeq: 0,
    pausedSteps: [],
    spentBudget: 0,
    deliveredImpact: []
  };
  return freezeInputChangeState(state);
}

// src/decision/track-record.ts
var TRUSTED_SOURCES = /* @__PURE__ */ new Set([
  "CONTROL_PLANE",
  "VALIDATION_RECEIPT",
  "HUMAN_CORRECTION"
]);
function buildTrackRecord(outcomes, roleId, scenarioId) {
  const record = {
    roleId,
    scenarioId,
    completed: 0,
    qcHits: 0,
    corrected: 0,
    adoptions: 0,
    opportunities: 0
  };
  for (const fact of outcomes) {
    if (fact.roleId !== roleId || fact.scenarioId !== scenarioId) continue;
    if (!TRUSTED_SOURCES.has(fact.source)) continue;
    switch (fact.kind) {
      case "COMPLETED":
        record.completed += 1;
        break;
      case "QC_HIT":
        record.qcHits += 1;
        break;
      case "CORRECTED":
        record.corrected += 1;
        break;
      case "ADOPTED":
        record.adoptions += 1;
        break;
      case "OPPORTUNITY":
        record.opportunities += 1;
        break;
    }
  }
  return record;
}
var ratio = (numerator, denominator) => denominator === 0 ? null : numerator / denominator;
function trackMetric(record, metric) {
  switch (metric) {
    case "completed":
      return record.completed;
    case "qcHitRate":
      return ratio(record.qcHits, record.completed);
    case "correctedRate":
      return ratio(record.corrected, record.completed);
    case "adoptionRate":
      return ratio(record.adoptions, record.opportunities);
  }
}
var EXPERIENCE_LEVELS = ["junior", "senior", "expert"];
var EXPERIENCE_THRESHOLDS = {
  juniorCompleted: 5,
  seniorCompleted: 15,
  seniorCorrectedRate: 0.2,
  expertCompleted: 30,
  expertCorrectedRate: 0.1,
  expertQcHitRate: 0.2
};
function experienceLevelOf(record, thresholds = EXPERIENCE_THRESHOLDS) {
  if (record.completed < thresholds.juniorCompleted) return null;
  const correctedRate = trackMetric(record, "correctedRate");
  const qcHitRate = trackMetric(record, "qcHitRate");
  if (correctedRate === null || qcHitRate === null) return null;
  if (record.completed >= thresholds.expertCompleted && correctedRate < thresholds.expertCorrectedRate && qcHitRate >= thresholds.expertQcHitRate) {
    return "expert";
  }
  if (record.completed >= thresholds.seniorCompleted && correctedRate < thresholds.seniorCorrectedRate) {
    return "senior";
  }
  return "junior";
}
function tierAdjustmentOf(tier) {
  switch (tier) {
    case "junior":
      return {
        tier,
        autonomyDelta: -1,
        formation: "production-qc",
        requiresIndependentReview: true,
        basis: ["ROLE_TIER_JUNIOR", "FORMATION_PRODUCTION_QC", "AUTONOMY_TIGHTENED_ONE_LEVEL"]
      };
    case "expert":
      return {
        tier,
        autonomyDelta: 1,
        formation: "single-direct",
        requiresIndependentReview: false,
        basis: ["ROLE_TIER_EXPERT", "FORMATION_SINGLE_DIRECT", "AUTONOMY_RELAXED_ONE_LEVEL"]
      };
    case "senior":
      return {
        tier,
        autonomyDelta: 0,
        formation: void 0,
        requiresIndependentReview: false,
        basis: ["ROLE_TIER_SENIOR", "FORMATION_AS_DECLARED"]
      };
    default:
      return {
        tier: null,
        autonomyDelta: 0,
        formation: void 0,
        requiresIndependentReview: false,
        basis: ["ROLE_TIER_UNKNOWN", "FORMATION_AS_DECLARED"]
      };
  }
}
function shiftAutonomyByTier(level, delta) {
  const index = Math.min(LEVELS3.length - 1, Math.max(0, levelIndex(level) + delta));
  return LEVELS3[index];
}
var LEVELS3 = ["A0", "A1", "A2", "A3"];
var ACTION_RANGES = {
  release: { min: "A1", max: "A2" },
  other: { min: "A2", max: "A3" }
};
var levelIndex = (level) => LEVELS3.indexOf(level);
var inRange = (level, range) => levelIndex(level) >= levelIndex(range.min) && levelIndex(level) <= levelIndex(range.max);
var shiftWithinRange = (level, delta, range) => {
  const targetIndex = levelIndex(level) + delta;
  if (targetIndex < 0 || targetIndex >= LEVELS3.length) return void 0;
  const target = LEVELS3[targetIndex];
  return inRange(target, range) ? target : void 0;
};
var tighten = (input, range) => {
  const next = shiftWithinRange(input.base, -1, range);
  if (next === void 0) {
    return {
      level: input.base,
      direction: "UNCHANGED",
      basis: ["CORRECTED_RATE_AT_OR_ABOVE_TIGHTEN_THRESHOLD", "ACTION_RANGE_LOWER_BOUND"]
    };
  }
  return {
    level: next,
    direction: "TIGHTENED",
    basis: ["CORRECTED_RATE_AT_OR_ABOVE_TIGHTEN_THRESHOLD", "ACTION_RANGE_TIGHTEN_APPLIED"]
  };
};
function adjustedAutonomyLevel(input) {
  const range = ACTION_RANGES[input.action];
  if (!range || levelIndex(input.base) < 0 || levelIndex(input.tenantCap) < 0) {
    return { level: "A0", direction: "TIGHTENED", basis: ["INVALID_POLICY_LIMIT"] };
  }
  const ceiling = Math.min(levelIndex(input.tenantCap), levelIndex(range.max));
  if (levelIndex(input.base) > ceiling) {
    const reason = levelIndex(input.tenantCap) <= levelIndex(range.max) ? "TENANT_CAP_REACHED" : "ACTION_RANGE_UPPER_BOUND";
    return {
      level: LEVELS3[ceiling],
      direction: input.environmentChanged ? "RESET" : "TIGHTENED",
      basis: input.environmentChanged ? ["ENVIRONMENT_CHANGED", reason] : [reason]
    };
  }
  if (input.environmentChanged) {
    return { level: input.base, direction: "RESET", basis: ["ENVIRONMENT_CHANGED"] };
  }
  if (!inRange(input.base, range)) {
    return { level: input.base, direction: "UNCHANGED", basis: ["BASE_OUTSIDE_ACTION_RANGE"] };
  }
  const correctedRate = trackMetric(input.record, "correctedRate");
  if (correctedRate !== null && correctedRate >= input.thresholds.tightenCorrectedRate) {
    return tighten(input, range);
  }
  const relaxable = input.record.completed >= input.thresholds.relaxCompleted && correctedRate !== null && correctedRate < input.thresholds.relaxCorrectedRate;
  if (!relaxable) {
    return { level: input.base, direction: "UNCHANGED", basis: ["NO_THRESHOLD_MET"] };
  }
  const next = shiftWithinRange(input.base, 1, range);
  if (next === void 0) {
    return {
      level: input.base,
      direction: "UNCHANGED",
      basis: ["COMPLETED_THRESHOLD_MET", "CORRECTED_RATE_BELOW_RELAX_THRESHOLD", "ACTION_RANGE_UPPER_BOUND"]
    };
  }
  if (levelIndex(next) > levelIndex(input.tenantCap)) {
    return {
      level: input.base,
      direction: "UNCHANGED",
      basis: ["COMPLETED_THRESHOLD_MET", "CORRECTED_RATE_BELOW_RELAX_THRESHOLD", "TENANT_CAP_REACHED"]
    };
  }
  return {
    level: next,
    direction: "RELAXED",
    basis: ["COMPLETED_THRESHOLD_MET", "CORRECTED_RATE_BELOW_RELAX_THRESHOLD", "ACTION_RANGE_RELAX_APPLIED"]
  };
}
function assertThresholdsEditable(input) {
  if (input.actorRole !== input.adminRole) {
    throw new InputChangeError("AUTONOMY_THRESHOLD_FORBIDDEN");
  }
}

// src/decision/intervention-quality.ts
var DEFAULT_SPOT_CHECK_TRIGGER = { passRate: 0.95, medianReviewMs: 12e4 };
var median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
var summarize = (scenarioId, packages) => {
  const firstPasses = packages.filter((item) => item.decisionCount === 1).length;
  const spotChecked = packages.filter((item) => item.spotChecked);
  const misjudged = spotChecked.filter((item) => item.misjudged).length;
  return {
    scenarioId,
    packages: packages.length,
    firstPassRate: packages.length === 0 ? null : firstPasses / packages.length,
    medianReviewMs: median(packages.map((item) => item.reviewMs)),
    spotCheckMisjudgeRate: spotChecked.length === 0 ? null : misjudged / spotChecked.length
  };
};
function interventionQuality(outcomes) {
  const buckets = /* @__PURE__ */ new Map();
  for (const outcome of outcomes) {
    const bucket = buckets.get(outcome.scenarioId);
    if (bucket === void 0) buckets.set(outcome.scenarioId, [outcome]);
    else bucket.push(outcome);
  }
  return [...buckets.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([scenarioId, packages]) => summarize(scenarioId, packages));
}
function autoSpotCheck(quality, trigger) {
  if (quality === null) return false;
  const passRateHit = quality.firstPassRate !== null && quality.firstPassRate > trigger.passRate;
  const shortReviewHit = quality.medianReviewMs !== null && quality.medianReviewMs < trigger.medianReviewMs;
  return passRateHit || shortReviewHit;
}

// src/handoff/handoff-schema.ts
import { createHash as createHash4 } from "node:crypto";
var HANDOFF_SCHEMA = "dsh.handoff/1";
var HandoffError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var HANDOFF_KEYS = [
  "schema",
  "handoffId",
  "kind",
  "fromStepId",
  "toStepId",
  "sourceRevision",
  "contentDigest",
  "content",
  "issuedAt",
  "runRef"
];
var HANDOFF_KEY_SET = new Set(HANDOFF_KEYS);
var HANDOFF_KINDS = ["draft", "contribution", "review", "clarification"];
var RUN_REF_KEYS = ["runId", "launchId", "fencingToken"];
var RUN_REF_KEY_SET = new Set(RUN_REF_KEYS);
var isJsonObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isHandoffKind = (value) => typeof value === "string" && HANDOFF_KINDS.includes(value);
var hasOwn = (record, key) => Object.prototype.hasOwnProperty.call(record, key);
function contentDigestOf(content) {
  if (!isJsonObject(content)) throw new HandoffError("HANDOFF_CONTENT_NOT_STRUCTURED", "content \u5FC5\u987B\u662F\u7ED3\u6784\u5316 JSON \u5BF9\u8C61");
  return createHash4("sha256").update(JSON.stringify(content)).digest("hex");
}
function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
}
function deepFreezeArtifact(artifact) {
  deepFreeze(artifact);
  return artifact;
}
function parseRunRef(value) {
  if (!isJsonObject(value)) throw new HandoffError("HANDOFF_INVALID", "runRef \u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  for (const key of Object.keys(value)) {
    if (!RUN_REF_KEY_SET.has(key)) throw new HandoffError("HANDOFF_INVALID", `runRef \u5B58\u5728\u672A\u77E5\u952E: ${key}`);
  }
  for (const key of RUN_REF_KEYS) {
    if (!hasOwn(value, key)) throw new HandoffError("HANDOFF_INVALID", `runRef \u7F3A\u5C11\u952E: ${key}`);
  }
  const runId = value["runId"];
  if (typeof runId !== "string" || !runId.trim()) throw new HandoffError("HANDOFF_INVALID", "runRef.runId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const launchId = value["launchId"];
  if (typeof launchId !== "string" || !launchId.trim()) throw new HandoffError("HANDOFF_INVALID", "runRef.launchId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const fencingToken = value["fencingToken"];
  if (typeof fencingToken !== "number" || !Number.isSafeInteger(fencingToken) || fencingToken < 0) {
    throw new HandoffError("HANDOFF_INVALID", "runRef.fencingToken \u5FC5\u987B\u662F\u975E\u8D1F\u6574\u6570");
  }
  return { runId, launchId, fencingToken };
}
function parseRecord(value) {
  if (!isJsonObject(value)) throw new HandoffError("HANDOFF_INVALID", "\u4EA4\u63A5\u4EF6\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  for (const key of Object.keys(value)) {
    if (!HANDOFF_KEY_SET.has(key)) throw new HandoffError("HANDOFF_INVALID", `\u4EA4\u63A5\u4EF6\u5B58\u5728\u672A\u77E5\u952E: ${key}`);
  }
  for (const key of HANDOFF_KEYS) {
    if (!hasOwn(value, key)) throw new HandoffError("HANDOFF_INVALID", `\u4EA4\u63A5\u4EF6\u7F3A\u5C11\u952E: ${key}`);
  }
  if (value["schema"] !== HANDOFF_SCHEMA) {
    throw new HandoffError("HANDOFF_INVALID", `\u4EA4\u63A5\u4EF6 schema \u5FC5\u987B\u662F ${HANDOFF_SCHEMA}`);
  }
  const handoffId = value["handoffId"];
  if (typeof handoffId !== "string" || !handoffId.trim()) throw new HandoffError("HANDOFF_INVALID", "handoffId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const kind = value["kind"];
  if (!isHandoffKind(kind)) throw new HandoffError("HANDOFF_INVALID", `kind \u5FC5\u987B\u662F ${HANDOFF_KINDS.join("/")}`);
  const fromStepId = value["fromStepId"];
  if (typeof fromStepId !== "string" || !fromStepId.trim()) throw new HandoffError("HANDOFF_INVALID", "fromStepId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const toStepId = value["toStepId"];
  if (typeof toStepId !== "string" || !toStepId.trim()) throw new HandoffError("HANDOFF_INVALID", "toStepId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const sourceRevision = value["sourceRevision"];
  if (typeof sourceRevision !== "number" || !Number.isSafeInteger(sourceRevision) || sourceRevision < 1) {
    throw new HandoffError("HANDOFF_INVALID", "sourceRevision \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  const issuedAt = value["issuedAt"];
  if (typeof issuedAt !== "string" || !issuedAt.trim()) throw new HandoffError("HANDOFF_INVALID", "issuedAt \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  const runRef = parseRunRef(value["runRef"]);
  const content = value["content"];
  if (!isJsonObject(content)) {
    throw new HandoffError("HANDOFF_CONTENT_NOT_STRUCTURED", "content \u5FC5\u987B\u662F\u7ED3\u6784\u5316 JSON \u5BF9\u8C61\uFF0C\u7EAF\u5BF9\u8BDD\u6587\u672C\u4E0D\u662F\u5408\u6CD5\u4EA4\u63A5\u4EF6");
  }
  const contentDigest = value["contentDigest"];
  if (typeof contentDigest !== "string") throw new HandoffError("HANDOFF_INVALID", "contentDigest \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
  const actualDigest = contentDigestOf(content);
  if (actualDigest !== contentDigest) {
    throw new HandoffError("HANDOFF_DIGEST_MISMATCH", `content \u6458\u8981\u4E0D\u7B26: \u8BB0\u5F55 ${contentDigest} != \u590D\u7B97 ${actualDigest}`);
  }
  const artifact = {
    schema: HANDOFF_SCHEMA,
    handoffId,
    kind,
    fromStepId,
    toStepId,
    sourceRevision,
    contentDigest: actualDigest,
    content,
    issuedAt,
    runRef
  };
  return artifact;
}
function sealHandoff(fields, content) {
  const record = {
    schema: HANDOFF_SCHEMA,
    handoffId: fields.handoffId,
    kind: fields.kind,
    fromStepId: fields.fromStepId,
    toStepId: fields.toStepId,
    sourceRevision: fields.sourceRevision,
    contentDigest: contentDigestOf(content),
    content,
    issuedAt: fields.issuedAt,
    runRef: { runId: fields.runRef.runId, launchId: fields.runRef.launchId, fencingToken: fields.runRef.fencingToken }
  };
  return deepFreezeArtifact(parseRecord(record));
}
function parseHandoff(value) {
  return deepFreezeArtifact(parseRecord(value));
}

// src/handoff/accept.ts
var rejection = (reason, artifact, currentRevision) => ({
  accepted: false,
  reason,
  handoffId: artifact.handoffId,
  sourceRevision: artifact.sourceRevision,
  currentRevision
});
function inspectHandoff(artifact, probe) {
  if (typeof probe.expectedSchema !== "string" || !probe.expectedSchema.trim()) {
    throw new HandoffError("HANDOFF_INVALID", "expectedSchema \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  if (!Number.isSafeInteger(probe.currentRevision) || probe.currentRevision < 1) {
    throw new HandoffError("HANDOFF_INVALID", "currentRevision \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  if (artifact.schema !== probe.expectedSchema) return rejection("HANDOFF_SCHEMA_MISMATCH", artifact, probe.currentRevision);
  if (artifact.sourceRevision < probe.currentRevision) {
    return rejection("HANDOFF_SOURCE_REVISION_STALE", artifact, probe.currentRevision);
  }
  if (artifact.sourceRevision > probe.currentRevision) {
    return rejection("HANDOFF_SOURCE_REVISION_AHEAD", artifact, probe.currentRevision);
  }
  return { accepted: true };
}
function assertHandoffAcceptable(artifact, probe) {
  const inspection = inspectHandoff(artifact, probe);
  if (inspection.accepted) return;
  throw new HandoffError(
    inspection.reason,
    `\u4EA4\u63A5\u4EF6\u62D2\u6536 ${inspection.reason}: handoffId=${inspection.handoffId} sourceRevision=${inspection.sourceRevision} currentRevision=${inspection.currentRevision}`
  );
}

// src/handoff/review-validity.ts
function isReviewCurrent(reviewHandoff, probe) {
  if (reviewHandoff.kind !== "review") throw new HandoffError("HANDOFF_INVALID", "\u590D\u6838\u7ED3\u8BBA\u5FC5\u987B\u6765\u81EA kind=review \u7684\u4EA4\u63A5\u4EF6");
  if (!Number.isSafeInteger(reviewHandoff.sourceRevision) || reviewHandoff.sourceRevision < 1) {
    throw new HandoffError("HANDOFF_INVALID", "\u590D\u6838\u4EA4\u63A5\u4EF6\u7684 sourceRevision \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  if (!Number.isSafeInteger(probe.candidateRevision) || probe.candidateRevision < 1) {
    throw new HandoffError("HANDOFF_INVALID", "candidateRevision \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  if (reviewHandoff.sourceRevision !== probe.candidateRevision) {
    return {
      current: false,
      reason: "REVIEW_CONCLUSION_STALE",
      sourceRevision: reviewHandoff.sourceRevision,
      candidateRevision: probe.candidateRevision
    };
  }
  return { current: true };
}

// src/orchestration/frozen-role-context.ts
import { createHash as createHash5 } from "node:crypto";
var FROZEN_ROLE_CONTEXT_SCHEMA = "dsh.frozen-role-context/1";
var FROZEN_ROLE_SOURCE = "plan-steps";
var FROZEN_ROLE_CONTEXT_ERROR = "FROZEN_ROLE_CONTEXT_INVALID";
var FROZEN_SUPPLIER_ROLE_ALIASES = ["edc-builder", "clinical.edc-builder"];
var FrozenRoleContextError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
    this.name = "FrozenRoleContextError";
  }
  code;
};
var invalid2 = (detail) => new FrozenRoleContextError(FROZEN_ROLE_CONTEXT_ERROR, detail);
var FROZEN_KEYS = [
  "schema",
  "scenarioId",
  "scenarioDigest",
  "supplierRoles",
  "executionRoles",
  "roleSource",
  "bindingDigest"
];
var IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var DIGEST = /^[0-9a-f]{64}$/;
var isPlainObject4 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var assertClosedKeys2 = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid2(`${label} \u542B\u672A\u77E5\u952E ${key}`);
  }
};
var parseText = (value, label) => {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw invalid2(`${label} \u975E\u6CD5: ${String(value)}`);
  return value;
};
var parseDigest = (value, label) => {
  if (typeof value !== "string" || !DIGEST.test(value)) throw invalid2(`${label} \u975E\u6CD5: ${String(value)}`);
  return value;
};
var parseRoleList = (value, label) => {
  if (!Array.isArray(value) || value.length === 0) throw invalid2(`${label} \u5FC5\u987B\u662F\u975E\u7A7A\u6570\u7EC4`);
  const roles = value.map((roleId, index) => parseText(roleId, `${label}[${index}]`));
  if (new Set(roles).size !== roles.length) throw invalid2(`${label} \u542B\u91CD\u590D\u89D2\u8272`);
  return roles;
};
var isSupplierAlias = (roleId) => FROZEN_SUPPLIER_ROLE_ALIASES.includes(roleId);
var isReservedSupplierName = (roleId) => FROZEN_SUPPLIER_ROLE_ALIASES.includes(roleId.trim().toLowerCase());
var validatePartition = (supplierRoles, executionRoles) => {
  if (supplierRoles.length === 0) throw invalid2("supplierRoles \u4E0D\u5F97\u4E3A\u7A7A");
  if (!supplierRoles.some(isSupplierAlias)) throw invalid2("supplierRoles \u7F3A\u5C11\u4F9B\u6750\u89D2\u8272");
  for (const roleId of supplierRoles) {
    if (!isSupplierAlias(roleId)) throw invalid2(`supplierRoles \u542B\u975E\u4F9B\u6750\u89D2\u8272: ${roleId}`);
  }
  for (const roleId of executionRoles) {
    if (isReservedSupplierName(roleId)) throw invalid2(`executionRoles \u6DF7\u5165\u4F9B\u6750\u89D2\u8272: ${roleId}`);
  }
};
function frozenCanonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(frozenCanonicalJson).join(",")}]`;
  if (isPlainObject4(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== void 0).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${frozenCanonicalJson(value[key])}`).join(",")}}`;
  }
  throw invalid2("non-json-value");
}
var sha256 = (value) => createHash5("sha256").update(frozenCanonicalJson(value)).digest("hex");
var frozenRoleContextDigest = (fields) => {
  const { planWithoutContext, ...context } = fields;
  return sha256({
    context: { schema: FROZEN_ROLE_CONTEXT_SCHEMA, ...context },
    plan: planWithoutContext
  });
};
var stepsExecutionRoles = (planWithoutContext) => {
  const steps = planWithoutContext.steps;
  if (!Array.isArray(steps) || steps.length === 0) throw invalid2("plan.steps \u5FC5\u987B\u662F\u975E\u7A7A\u6570\u7EC4");
  const roles = [];
  for (const step of steps) {
    if (!isPlainObject4(step)) throw invalid2("plan.steps[] \u4E0D\u662F\u5BF9\u8C61");
    const roleId = parseText(step.roleId, "plan.steps[].roleId");
    if (!roles.includes(roleId)) roles.push(roleId);
  }
  return roles;
};
var withoutFrozenRoleContext = (plan) => {
  const { frozenRoleContext: _omitted, ...rest } = plan;
  return rest;
};
var sameRoles = (left, right) => left.length === right.length && left.every((roleId, index) => roleId === right[index]);
function parseFrozenRoleContext(value) {
  if (!isPlainObject4(value)) throw invalid2("frozenRoleContext \u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys2(value, FROZEN_KEYS, "frozenRoleContext");
  if (value.schema !== FROZEN_ROLE_CONTEXT_SCHEMA) {
    throw invalid2(`schema \u5FC5\u987B\u662F ${FROZEN_ROLE_CONTEXT_SCHEMA}`);
  }
  const scenarioId = parseText(value.scenarioId, "scenarioId");
  const scenarioDigest = parseDigest(value.scenarioDigest, "scenarioDigest");
  const supplierRoles = parseRoleList(value.supplierRoles, "supplierRoles");
  const executionRoles = parseRoleList(value.executionRoles, "executionRoles");
  validatePartition(supplierRoles, executionRoles);
  if (value.roleSource !== FROZEN_ROLE_SOURCE) throw invalid2(`roleSource \u5FC5\u987B\u662F ${FROZEN_ROLE_SOURCE}`);
  const bindingDigest = parseDigest(value.bindingDigest, "bindingDigest");
  return {
    schema: FROZEN_ROLE_CONTEXT_SCHEMA,
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    bindingDigest
  };
}
function createFrozenRoleContext(input) {
  if (!isPlainObject4(input)) throw invalid2("input \u5FC5\u987B\u662F\u5BF9\u8C61");
  if (!isPlainObject4(input.planWithoutContext)) throw invalid2("planWithoutContext \u5FC5\u987B\u662F\u5BF9\u8C61");
  if ("frozenRoleContext" in input.planWithoutContext) throw invalid2("planWithoutContext \u4E0D\u5F97\u542B frozenRoleContext");
  const scenarioId = parseText(input.scenarioId, "scenarioId");
  const scenarioDigest = parseDigest(input.scenarioDigest, "scenarioDigest");
  const supplierRoles = parseRoleList(input.supplierRoles, "supplierRoles");
  const executionRoles = parseRoleList(input.executionRoles, "executionRoles");
  validatePartition(supplierRoles, executionRoles);
  const plan = input.planWithoutContext;
  if (plan.scenarioId !== scenarioId) throw invalid2("scenarioId \u4E0E\u8BA1\u5212\u4E0D\u4E00\u81F4");
  const stepRoles = stepsExecutionRoles(plan);
  if (!sameRoles(stepRoles, executionRoles)) throw invalid2("executionRoles \u4E0E\u8BA1\u5212\u6B65\u9AA4\u4E0D\u4E00\u81F4");
  const bindingDigest = frozenRoleContextDigest({
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    planWithoutContext: plan
  });
  return parseFrozenRoleContext({
    schema: FROZEN_ROLE_CONTEXT_SCHEMA,
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    bindingDigest
  });
}
function verifyFrozenRoleContext(plan) {
  if (!isPlainObject4(plan)) throw invalid2("\u8BA1\u5212\u5FC5\u987B\u662F\u5BF9\u8C61");
  const raw = plan.frozenRoleContext;
  if (raw === void 0) return void 0;
  const context = parseFrozenRoleContext(raw);
  if (plan.scenarioId !== context.scenarioId) throw invalid2("scenarioId \u4E0E\u8BA1\u5212\u4E0D\u4E00\u81F4");
  const planWithoutContext = withoutFrozenRoleContext(plan);
  const stepRoles = stepsExecutionRoles(planWithoutContext);
  if (!sameRoles(stepRoles, context.executionRoles)) throw invalid2("executionRoles \u4E0E\u8BA1\u5212\u6B65\u9AA4\u4E0D\u4E00\u81F4");
  const expected = frozenRoleContextDigest({
    scenarioId: context.scenarioId,
    scenarioDigest: context.scenarioDigest,
    supplierRoles: context.supplierRoles,
    executionRoles: context.executionRoles,
    roleSource: context.roleSource,
    planWithoutContext
  });
  if (context.bindingDigest !== expected) throw invalid2("bindingDigest \u4E0E\u8BA1\u5212\u4E0D\u4E00\u81F4");
  return context;
}

// src/orchestration/plan-schema.ts
var OrchestrationPlanError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var ORCHESTRATION_PLAN_SCHEMA = "dsh.orchestration-plan/1";
var PLAN_KEYS = /* @__PURE__ */ new Set([
  "schema",
  "planId",
  "version",
  "parentVersion",
  "scenarioId",
  "triggerObservationRef",
  "changeReason",
  "predicateRegistryRevision",
  "steps",
  "budget",
  "frozenRoleContext"
]);
var STEP_KEYS = /* @__PURE__ */ new Set([
  "stepId",
  "roleId",
  "dependsOn",
  "inputs",
  "outputs",
  "alternativeTools",
  "evidenceRefs",
  "doneWhen",
  "budget",
  "started"
]);
var PLAN_BUDGET_KEYS = /* @__PURE__ */ new Set(["maxSteps", "maxTokens", "maxDurationMs", "maxRetries", "maxConcurrency"]);
var STEP_BUDGET_KEYS = /* @__PURE__ */ new Set(["tokens", "durationMs"]);
var DONE_WHEN_KEYS = /* @__PURE__ */ new Set(["predicateIds"]);
var invalid3 = (detail) => new OrchestrationPlanError("ORCHESTRATION_PLAN_INVALID", detail);
var identifier3 = (value) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
var isPlainObject5 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var assertClosedKeys3 = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid3(`${label} \u542B\u672A\u77E5\u952E ${key}`);
  }
};
var parseIdentifier = (value, label) => {
  if (typeof value !== "string" || !identifier3(value)) throw invalid3(`${label} \u975E\u6CD5: ${String(value)}`);
  return value;
};
var parseIdentifierList = (value, label) => {
  if (!Array.isArray(value)) throw invalid3(`${label} \u5FC5\u987B\u662F\u6570\u7EC4`);
  return value.map((item, index) => parseIdentifier(item, `${label}[${index}]`));
};
var parseCount = (value, label, minimum) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw invalid3(`${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E ${minimum} \u7684\u6574\u6570: ${String(value)}`);
  }
  return value;
};
var parsePositiveVersion = (value, label) => parseCount(value, label, 1);
var parseOptionalVersion = (value, label) => {
  if (value === void 0) return void 0;
  return parsePositiveVersion(value, label);
};
var parseOptionalText = (value, label) => {
  if (value === void 0) return void 0;
  if (typeof value !== "string" || !value.trim()) throw invalid3(`${label} \u5FC5\u987B\u662F\u975E\u7A7A\u6587\u6848`);
  return value;
};
var parseStepBudget = (value, label) => {
  if (!isPlainObject5(value)) throw invalid3(`${label} \u4E0D\u662F\u5BF9\u8C61`);
  assertClosedKeys3(value, STEP_BUDGET_KEYS, label);
  return {
    tokens: parseCount(value.tokens, `${label}.tokens`, 1),
    durationMs: parseCount(value.durationMs, `${label}.durationMs`, 1)
  };
};
var parseDoneWhen = (value, label) => {
  if (!isPlainObject5(value)) throw invalid3(`${label} \u4E0D\u662F\u5BF9\u8C61`);
  assertClosedKeys3(value, DONE_WHEN_KEYS, label);
  const predicateIds = parseIdentifierList(value.predicateIds, `${label}.predicateIds`);
  if (predicateIds.length === 0) throw invalid3(`${label}.predicateIds \u4E0D\u5F97\u4E3A\u7A7A`);
  return { predicateIds };
};
var parseStep = (value, index) => {
  const label = `steps[${index}]`;
  if (!isPlainObject5(value)) throw invalid3(`${label} \u4E0D\u662F\u5BF9\u8C61`);
  assertClosedKeys3(value, STEP_KEYS, label);
  if (typeof value.started !== "boolean") throw invalid3(`${label}.started \u5FC5\u987B\u662F\u5E03\u5C14\u503C`);
  return {
    stepId: parseIdentifier(value.stepId, `${label}.stepId`),
    roleId: parseIdentifier(value.roleId, `${label}.roleId`),
    dependsOn: parseIdentifierList(value.dependsOn, `${label}.dependsOn`),
    inputs: parseIdentifierList(value.inputs, `${label}.inputs`),
    outputs: parseIdentifierList(value.outputs, `${label}.outputs`),
    alternativeTools: parseIdentifierList(value.alternativeTools, `${label}.alternativeTools`),
    evidenceRefs: parseIdentifierList(value.evidenceRefs, `${label}.evidenceRefs`),
    doneWhen: parseDoneWhen(value.doneWhen, `${label}.doneWhen`),
    budget: parseStepBudget(value.budget, `${label}.budget`),
    started: value.started
  };
};
var parsePlanBudget = (value) => {
  if (!isPlainObject5(value)) throw invalid3("budget \u4E0D\u662F\u5BF9\u8C61");
  assertClosedKeys3(value, PLAN_BUDGET_KEYS, "budget");
  return {
    maxSteps: parseCount(value.maxSteps, "budget.maxSteps", 1),
    maxTokens: parseCount(value.maxTokens, "budget.maxTokens", 1),
    maxDurationMs: parseCount(value.maxDurationMs, "budget.maxDurationMs", 1),
    maxRetries: parseCount(value.maxRetries, "budget.maxRetries", 0),
    maxConcurrency: parseCount(value.maxConcurrency, "budget.maxConcurrency", 1)
  };
};
var parseSteps = (value) => {
  if (!Array.isArray(value)) throw invalid3("steps \u5FC5\u987B\u662F\u6570\u7EC4");
  if (value.length === 0) throw invalid3("steps \u4E0D\u5F97\u4E3A\u7A7A");
  const steps = value.map((item, index) => parseStep(item, index));
  const seen = /* @__PURE__ */ new Set();
  for (const step of steps) {
    if (seen.has(step.stepId)) throw invalid3(`\u6B65\u9AA4\u53F7\u91CD\u590D ${step.stepId}`);
    seen.add(step.stepId);
  }
  return steps;
};
function parseOrchestrationPlan(value) {
  if (!isPlainObject5(value)) throw invalid3("\u7F16\u6392\u8BA1\u5212\u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys3(value, PLAN_KEYS, "\u7F16\u6392\u8BA1\u5212");
  if (value.schema !== ORCHESTRATION_PLAN_SCHEMA) {
    throw invalid3(`schema \u5FC5\u987B\u662F ${ORCHESTRATION_PLAN_SCHEMA}`);
  }
  const version = parsePositiveVersion(value.version, "version");
  const parentVersion = parseOptionalVersion(value.parentVersion, "parentVersion");
  const base = {
    schema: ORCHESTRATION_PLAN_SCHEMA,
    planId: parseIdentifier(value.planId, "planId"),
    version,
    parentVersion,
    scenarioId: parseIdentifier(value.scenarioId, "scenarioId"),
    triggerObservationRef: parseOptionalText(value.triggerObservationRef, "triggerObservationRef"),
    changeReason: parseOptionalText(value.changeReason, "changeReason"),
    predicateRegistryRevision: parseIdentifier(value.predicateRegistryRevision, "predicateRegistryRevision"),
    steps: parseSteps(value.steps),
    budget: parsePlanBudget(value.budget)
  };
  if (value.frozenRoleContext === void 0) return base;
  let frozenRoleContext;
  try {
    const verified = verifyFrozenRoleContext({ ...base, frozenRoleContext: value.frozenRoleContext });
    if (verified === void 0) throw new FrozenRoleContextError("FROZEN_ROLE_CONTEXT_INVALID", "missing");
    frozenRoleContext = verified;
  } catch (error) {
    if (error instanceof FrozenRoleContextError) throw invalid3(`frozenRoleContext: ${error.message}`);
    throw error;
  }
  return { ...base, frozenRoleContext };
}

// src/orchestration/plan-validate.ts
var roleProblems = (plan, context) => {
  const allowed = new Set(context.allowedRoles);
  const problems = [];
  for (const step of plan.steps) {
    if (!allowed.has(step.roleId)) {
      problems.push({ code: "PLAN_ROLE_NOT_ALLOWED", stepId: step.stepId, detail: `\u89D2\u8272\u4E0D\u5728\u5141\u8BB8\u8303\u56F4 ${step.roleId}` });
    } else if (!context.roleExists(step.roleId)) {
      problems.push({ code: "PLAN_ROLE_NOT_ALLOWED", stepId: step.stepId, detail: `\u89D2\u8272\u4E0D\u5B58\u5728 ${step.roleId}` });
    }
  }
  return problems;
};
var budgetProblems = (plan, context) => {
  const problems = [];
  const scenario = context.scenarioBudget;
  const over = (label, actual, cap) => {
    if (actual > cap) problems.push({ code: "PLAN_BUDGET_EXCEEDED", detail: `${label} \u8D85\u573A\u666F\u4E0A\u9650 ${actual} > ${cap}` });
  };
  over("budget.maxSteps", plan.budget.maxSteps, scenario.maxSteps);
  over("budget.maxTokens", plan.budget.maxTokens, scenario.maxTokens);
  over("budget.maxDurationMs", plan.budget.maxDurationMs, scenario.maxDurationMs);
  over("budget.maxRetries", plan.budget.maxRetries, scenario.maxRetries);
  over("budget.maxConcurrency", plan.budget.maxConcurrency, scenario.maxConcurrency);
  over("steps.length", plan.steps.length, scenario.maxSteps);
  for (const step of plan.steps) {
    over(`step:${step.stepId}.tokens`, step.budget.tokens, plan.budget.maxTokens);
    over(`step:${step.stepId}.durationMs`, step.budget.durationMs, plan.budget.maxDurationMs);
  }
  return problems;
};
var unknownDependencyProblems = (plan) => {
  const known = new Set(plan.steps.map((step) => step.stepId));
  const problems = [];
  for (const step of plan.steps) {
    for (const dependency of step.dependsOn) {
      if (!known.has(dependency)) {
        problems.push({ code: "PLAN_UNKNOWN_DEPENDENCY", stepId: step.stepId, detail: `\u4F9D\u8D56\u6307\u5411\u4E0D\u5B58\u5728\u7684\u6B65\u9AA4 ${dependency}` });
      }
    }
  }
  return problems;
};
var findCycle = (plan) => {
  const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
  const done = /* @__PURE__ */ new Set();
  const path = [];
  const onPath = /* @__PURE__ */ new Set();
  const visit = (step) => {
    if (done.has(step.stepId)) return void 0;
    path.push(step.stepId);
    onPath.add(step.stepId);
    for (const dependency of step.dependsOn) {
      const next = byId.get(dependency);
      if (next === void 0) continue;
      if (onPath.has(dependency)) {
        return [...path.slice(path.indexOf(dependency)), dependency];
      }
      const cycle = visit(next);
      if (cycle !== void 0) return cycle;
    }
    path.pop();
    onPath.delete(step.stepId);
    done.add(step.stepId);
    return void 0;
  };
  for (const step of plan.steps) {
    const cycle = visit(step);
    if (cycle !== void 0) return cycle;
  }
  return void 0;
};
var dependencyCycleProblems = (plan) => {
  const cycle = findCycle(plan);
  if (cycle === void 0) return [];
  return [{ code: "PLAN_DEPENDENCY_CYCLE", detail: `\u6B65\u9AA4\u4F9D\u8D56\u6210\u73AF ${cycle.join(" -> ")}` }];
};
var predicateProblems = (plan, context) => {
  const problems = [];
  for (const step of plan.steps) {
    for (const predicateId of step.doneWhen.predicateIds) {
      if (!context.predicateRegistered(predicateId)) {
        problems.push({ code: "PLAN_PREDICATE_UNKNOWN", stepId: step.stepId, detail: `\u8C13\u8BCD\u672A\u5728\u7248\u672C ${plan.predicateRegistryRevision} \u6CE8\u518C ${predicateId}` });
      }
    }
  }
  return problems;
};
var requiredPredicateProblems = (plan, context) => {
  const declared = new Set(plan.steps.flatMap((step) => [...step.doneWhen.predicateIds]));
  const problems = [];
  for (const predicateId of context.requiredPredicateIds) {
    if (!declared.has(predicateId)) {
      problems.push({ code: "PLAN_REQUIRED_PREDICATE_MISSING", detail: `\u7F3A\u5C11\u5FC5\u68C0\u8C13\u8BCD ${predicateId}` });
    }
  }
  return problems;
};
var selfCertifyingProblems = (plan) => {
  const problems = [];
  for (const step of plan.steps) {
    const ownOutputs = new Set(step.outputs);
    const selfDeclared = step.doneWhen.predicateIds.filter((predicateId) => ownOutputs.has(predicateId));
    if (selfDeclared.length > 0 && selfDeclared.length === step.doneWhen.predicateIds.length) {
      problems.push({ code: "PLAN_SELF_CERTIFYING_CONDITION", stepId: step.stepId, detail: `\u5B8C\u6210\u6761\u4EF6\u53EA\u7528\u672C\u6B65\u8F93\u51FA\u81EA\u8BC1 ${selfDeclared.join(", ")}` });
    }
  }
  return problems;
};
function validatePlan(plan, context) {
  return [
    ...roleProblems(plan, context),
    ...budgetProblems(plan, context),
    ...unknownDependencyProblems(plan),
    ...dependencyCycleProblems(plan),
    ...predicateProblems(plan, context),
    ...requiredPredicateProblems(plan, context),
    ...selfCertifyingProblems(plan)
  ];
}
function explainAdjudicators(plan, context) {
  const adjudicators = [];
  for (const step of plan.steps) {
    const ownOutputs = new Set(step.outputs);
    for (const predicateId of step.doneWhen.predicateIds) {
      const machineVerified = context.predicateRegistered(predicateId) && !ownOutputs.has(predicateId);
      adjudicators.push({
        stepId: step.stepId,
        predicateId,
        adjudicatedBy: machineVerified ? predicateId : void 0
      });
    }
  }
  return adjudicators;
}

// src/orchestration/plan-revision.ts
var MAX_PLAN_REISSUES = 2;
var revisionError = (code, detail) => new OrchestrationPlanError(code, detail);
var stepSignature = (step) => {
  const sorted = (values) => [...values].sort().join("|");
  return [
    step.roleId,
    sorted(step.dependsOn),
    sorted(step.inputs),
    sorted(step.outputs),
    sorted(step.alternativeTools),
    sorted(step.evidenceRefs),
    sorted(step.doneWhen.predicateIds),
    String(step.budget.tokens),
    String(step.budget.durationMs)
  ].join("#");
};
var assertReferencesCurrent = (current, proposal) => {
  if (proposal.planId !== current.planId || proposal.parentVersion !== current.version) {
    throw revisionError(
      "PLAN_VERSION_CONFLICT",
      `proposal \u57FA\u4E8E ${proposal.parentVersion ?? "\u65E0"}\uFF0C\u4F46\u73B0\u6709\u8BA1\u5212\u7248\u672C\u662F ${current.version}`
    );
  }
};
var assertRevisionReason = (request) => {
  if (!request.triggerObservationRef.trim() || !request.changeReason.trim()) {
    throw revisionError("PLAN_REVISION_REASON_MISSING", "\u4FEE\u8BA2\u5FC5\u987B\u5E26\u89E6\u53D1\u89C2\u5BDF\u4E0E\u53D8\u66F4\u539F\u56E0");
  }
};
var assertStartedStepsImmutable = (current, proposal, affectedStepIds) => {
  const proposed = new Map(proposal.steps.map((step) => [step.stepId, step]));
  for (const step of current.steps) {
    if (!step.started) continue;
    const revised = proposed.get(step.stepId);
    if (revised === void 0 || stepSignature(revised) !== stepSignature(step)) {
      throw revisionError("PLAN_STARTED_STEP_IMMUTABLE", `\u5DF2\u542F\u52A8\u6B65\u9AA4\u4E0D\u53EF\u6539 ${step.stepId}`);
    }
  }
  const existing = new Set(current.steps.map((step) => step.stepId));
  for (const step of proposal.steps) {
    if (!existing.has(step.stepId) && step.started) {
      throw revisionError("PLAN_STARTED_STEP_IMMUTABLE", `\u65B0\u589E\u6B65\u9AA4\u4E0D\u5F97\u6807\u8BB0\u5DF2\u542F\u52A8 ${step.stepId}`);
    }
  }
  for (const stepId of affectedStepIds) {
    const currentStep = current.steps.find((step) => step.stepId === stepId);
    if (currentStep === void 0) {
      throw revisionError("PLAN_REVISION_INVALID", `\u53D7\u5F71\u54CD\u6B65\u9AA4\u4E0D\u5B58\u5728 ${stepId}`);
    }
    if (currentStep.started) {
      throw revisionError("PLAN_STARTED_STEP_IMMUTABLE", `\u53D7\u5F71\u54CD\u6B65\u9AA4\u5DF2\u542F\u52A8 ${stepId}`);
    }
  }
};
var mergeSteps = (current, proposal) => proposal.steps.map((step) => {
  const previous = current.steps.find((candidate) => candidate.stepId === step.stepId);
  if (previous !== void 0 && previous.started) return { ...previous };
  return { ...step, started: false };
});
var assertRevisionValid = (revised, context) => {
  const problems = validatePlan(revised, context);
  if (problems.length > 0) {
    const detail = problems.map((problem) => `${problem.code}: ${problem.detail}`).join("; ");
    throw revisionError("PLAN_REVISION_INVALID", `\u4FEE\u8BA2\u672A\u901A\u8FC7\u6D3E\u53D1\u524D\u6821\u9A8C ${detail}`);
  }
};
function revisePlan(current, proposal, request) {
  assertReferencesCurrent(current, proposal);
  assertRevisionReason(request);
  assertStartedStepsImmutable(current, proposal, request.affectedStepIds);
  const revised = {
    schema: current.schema,
    planId: current.planId,
    version: current.version + 1,
    parentVersion: current.version,
    scenarioId: current.scenarioId,
    triggerObservationRef: request.triggerObservationRef,
    changeReason: request.changeReason,
    predicateRegistryRevision: proposal.predicateRegistryRevision,
    steps: mergeSteps(current, proposal),
    budget: { ...proposal.budget }
  };
  if (request.context !== void 0) assertRevisionValid(revised, request.context);
  return revised;
}
function assertReissueAllowed(invalidReissues, max = MAX_PLAN_REISSUES) {
  if (!Number.isSafeInteger(invalidReissues) || invalidReissues < 0) {
    throw revisionError("PLAN_REISSUE_LIMIT", `\u91CD\u51FA\u8BA1\u6570\u975E\u6CD5 ${String(invalidReissues)}`);
  }
  if (invalidReissues >= max) {
    throw revisionError("PLAN_REISSUE_LIMIT", `\u975E\u6CD5\u8BA1\u5212\u5DF2\u91CD\u51FA ${invalidReissues} \u6B21\uFF0C\u4E4B\u540E\u4EC5\u53EF\u8D70\u5DF2\u9A8C\u5408\u7EA6\u7684\u4FDD\u5B88\u961F\u5F62`);
  }
}

// src/orchestration/context-budget.ts
var ContextBudgetError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var SUMMARY_REQUIREMENTS = [
  { key: "negativeConditions", label: "\u5426\u5B9A\u6761\u4EF6" },
  { key: "counterExamples", label: "\u53CD\u4F8B" },
  { key: "permissions", label: "\u8BB8\u53EF" },
  { key: "unprovenActions", label: "\u7F3A\u8BC1\u52A8\u4F5C" }
];
var assertBudgetShape = (budget) => {
  const positive = (value, label) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new ContextBudgetError("CONTEXT_BUDGET_INVALID", `${label} \u5FC5\u987B\u662F\u6B63\u6574\u6570`);
    }
  };
  positive(budget.maxInputBytes, "maxInputBytes");
  positive(budget.maxSingleLineBytes, "maxSingleLineBytes");
  positive(budget.chunkBytes, "chunkBytes");
};
var assertInputShape = (input) => {
  const nonNegative = (value, label) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new ContextBudgetError("CONTEXT_BUDGET_INVALID", `${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 0 \u7684\u6574\u6570`);
    }
  };
  nonNegative(input.totalBytes, "totalBytes");
  nonNegative(input.maxLineBytes, "maxLineBytes");
};
var overTotalLimit = (budget, input) => input.totalBytes > budget.maxInputBytes;
var overSingleLineLimit = (budget, input) => input.maxLineBytes > budget.maxSingleLineBytes;
var segmentBoundBytes = (budget) => Math.min(budget.chunkBytes, budget.maxSingleLineBytes);
var segmentInput = (budget, input) => {
  const bound = segmentBoundBytes(budget);
  const segments = [];
  for (let offset = 0; offset < input.totalBytes; offset += bound) {
    segments.push({ offsetBytes: offset, lengthBytes: Math.min(bound, input.totalBytes - offset) });
  }
  return segments;
};
function planContextLoad(budget, input) {
  assertBudgetShape(budget);
  assertInputShape(input);
  const totalExceeded = overTotalLimit(budget, input);
  const lineExceeded = overSingleLineLimit(budget, input);
  if (!totalExceeded && !lineExceeded) return { mode: "inline" };
  if (budget.strategy === "extract") {
    const why2 = totalExceeded ? `\u8F93\u5165\u603B\u91CF ${input.totalBytes} \u8D85\u8FC7\u89D2\u8272\u4E0A\u9650 ${budget.maxInputBytes}` : `\u5355\u884C ${input.maxLineBytes} \u8D85\u8FC7\u89D2\u8272\u4E0A\u9650 ${budget.maxSingleLineBytes}`;
    return { mode: "extract", reason: `\u6539\u7528\u62BD\u53D6\u5DE5\u5177\uFF0C\u4E0D\u8BFB\u5168\u6587\uFF1A${why2}` };
  }
  const why = [
    totalExceeded ? `\u8F93\u5165\u603B\u91CF ${input.totalBytes} \u8D85\u8FC7\u89D2\u8272\u4E0A\u9650 ${budget.maxInputBytes}` : void 0,
    lineExceeded ? `\u5355\u884C ${input.maxLineBytes} \u8D85\u8FC7\u89D2\u8272\u4E0A\u9650 ${budget.maxSingleLineBytes}` : void 0
  ].filter((item) => item !== void 0).join("\uFF1B");
  return {
    mode: "segment",
    segments: segmentInput(budget, input),
    reason: `\u5F3A\u5236\u5206\u6BB5\uFF0C\u4E0D\u8BFB\u5168\u6587\uFF1A${why}`
  };
}
var isPlainObject6 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isNonEmptyStringArray = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim().length > 0);
var isNonEmptyText = (value) => typeof value === "string" && value.trim().length > 0;
function assertSummaryRetains(summary) {
  if (!isPlainObject6(summary)) {
    throw new ContextBudgetError("CONTEXT_SUMMARY_INCOMPLETE", "\u6458\u8981\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  const missing = [];
  for (const requirement of SUMMARY_REQUIREMENTS) {
    if (!isNonEmptyStringArray(summary[requirement.key])) missing.push(requirement.label);
  }
  if (!isNonEmptyText(summary.resumePoint)) missing.push("\u7EED\u8BFB\u4F4D\u7F6E");
  if (missing.length > 0) {
    throw new ContextBudgetError("CONTEXT_SUMMARY_INCOMPLETE", `\u6458\u8981\u7F3A\u5C11\u5F3A\u5236\u6761\u4EF6 ${missing.join("\u3001")}`);
  }
}

// src/orchestration/proposal.ts
var OrchestratorProposalError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var PROPOSAL_KINDS = ["tool-selection", "knowledge-retrieval", "consult"];
var PROPOSAL_KEYS = /* @__PURE__ */ new Set([
  "kind",
  "stepRef",
  "expectedPlanRevision",
  "triggerObservationRef",
  "rationale",
  "expectedObservation",
  "evidenceRefs",
  "target"
]);
var TARGET_KEYS = /* @__PURE__ */ new Set(["toolId", "retrievalQuery", "consultRoleId"]);
var TARGET_FIELD_KEYS = ["toolId", "retrievalQuery", "consultRoleId"];
var invalid4 = (detail) => new OrchestratorProposalError("PROPOSAL_INVALID", detail);
var isPlainObject7 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var assertClosedKeys4 = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid4(`${label} \u542B\u672A\u77E5\u952E ${key}`);
  }
};
var parseIdentifier2 = (value, label) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)) {
    throw invalid4(`${label} \u975E\u6CD5: ${String(value)}`);
  }
  return value;
};
var parseRevision = (value, label) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw invalid4(`${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570: ${String(value)}`);
  }
  return value;
};
var parseText2 = (value, label) => {
  if (typeof value !== "string" || !value.trim()) throw invalid4(`${label} \u5FC5\u987B\u662F\u975E\u7A7A\u6587\u6848`);
  return value;
};
var parseEvidenceRefs = (value, label) => {
  if (!Array.isArray(value)) throw invalid4(`${label} \u5FC5\u987B\u662F\u6570\u7EC4`);
  return value.map((item, index) => parseIdentifier2(item, `${label}[${index}]`));
};
var requiredTargetKey = (kind) => {
  if (kind === "tool-selection") return "toolId";
  if (kind === "knowledge-retrieval") return "retrievalQuery";
  return "consultRoleId";
};
var parseTarget = (value, kind) => {
  if (!isPlainObject7(value)) throw invalid4("target \u4E0D\u662F\u5BF9\u8C61");
  assertClosedKeys4(value, TARGET_KEYS, "target");
  const required = requiredTargetKey(kind);
  const target = {};
  if (value.toolId !== void 0) target.toolId = parseIdentifier2(value.toolId, "target.toolId");
  if (value.retrievalQuery !== void 0) target.retrievalQuery = parseText2(value.retrievalQuery, "target.retrievalQuery");
  if (value.consultRoleId !== void 0) target.consultRoleId = parseIdentifier2(value.consultRoleId, "target.consultRoleId");
  const others = TARGET_FIELD_KEYS.filter((key) => key !== required);
  for (const key of others) {
    if (target[key] !== void 0) throw invalid4(`kind=${kind} \u7684 target \u4E0D\u5F97\u643A\u5E26 ${key}`);
  }
  if (target[required] === void 0) throw invalid4(`kind=${kind} \u7684 target \u5FC5\u987B\u643A\u5E26 ${required}`);
  return target;
};
var parseKind = (value) => {
  if (value === "tool-selection" || value === "knowledge-retrieval" || value === "consult") return value;
  throw invalid4(`kind \u5FC5\u987B\u662F ${PROPOSAL_KINDS.join("|")} \u4E4B\u4E00: ${String(value)}`);
};
function parseProposal(value) {
  if (!isPlainObject7(value)) throw invalid4("\u7F16\u6392\u5EFA\u8BAE\u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys4(value, PROPOSAL_KEYS, "\u7F16\u6392\u5EFA\u8BAE");
  const kind = parseKind(value.kind);
  return {
    kind,
    stepRef: parseIdentifier2(value.stepRef, "stepRef"),
    expectedPlanRevision: parseRevision(value.expectedPlanRevision, "expectedPlanRevision"),
    triggerObservationRef: parseIdentifier2(value.triggerObservationRef, "triggerObservationRef"),
    rationale: parseText2(value.rationale, "rationale"),
    expectedObservation: parseText2(value.expectedObservation, "expectedObservation"),
    evidenceRefs: parseEvidenceRefs(value.evidenceRefs, "evidenceRefs"),
    target: parseTarget(value.target, kind)
  };
}

// src/orchestration/proposal-validate.ts
var rejected = (code, detail) => ({ accepted: false, code, detail });
var revisionCheck = (proposal, context) => {
  if (proposal.expectedPlanRevision === context.currentPlanRevision) return void 0;
  return rejected(
    "PROPOSAL_PLAN_REVISION_STALE",
    `\u671F\u671B\u8BA1\u5212\u4FEE\u8BA2 ${proposal.expectedPlanRevision}\uFF0C\u4F46\u5F53\u524D\u4FEE\u8BA2\u662F ${context.currentPlanRevision}`
  );
};
var evidenceCheck = (proposal, context) => {
  if (proposal.evidenceRefs.length === 0) {
    return rejected("PROPOSAL_EVIDENCE_MISSING", "\u8BC1\u636E\u5F15\u7528\u4E3A\u7A7A\uFF1A\u65E0\u4F9D\u636E\u7684\u81C6\u6D4B\u4E0D\u5F97\u66FF\u4EE3\u64CD\u4F5C");
  }
  const missing = proposal.evidenceRefs.filter((ref) => !context.evidenceExists(ref));
  if (missing.length > 0) {
    return rejected("PROPOSAL_EVIDENCE_MISSING", `\u8BC1\u636E\u5F15\u7528\u4E0D\u5B58\u5728 ${missing.join(", ")}`);
  }
  return void 0;
};
var scopeCheck = (proposal, context) => {
  if (proposal.kind === "tool-selection" && !context.allowedTools.includes(proposal.target.toolId ?? "")) {
    return rejected("PROPOSAL_TOOL_OUT_OF_SCOPE", `\u5DE5\u5177\u4E0D\u5728\u6388\u6743\u8303\u56F4 ${proposal.target.toolId ?? "\u7F3A\u5931"}`);
  }
  if (proposal.kind === "consult" && !context.consultableRoles.includes(proposal.target.consultRoleId ?? "")) {
    return rejected("PROPOSAL_CONSULT_ROLE_NOT_ALLOWED", `\u4F1A\u8BCA\u89D2\u8272\u4E0D\u5141\u8BB8 ${proposal.target.consultRoleId ?? "\u7F3A\u5931"}`);
  }
  return void 0;
};
var capCheck = (proposal, context) => {
  if (proposal.kind === "tool-selection" && context.usage.toolCalls >= context.caps.maxToolCalls) {
    return rejected("PROPOSAL_CAP_EXCEEDED", `\u5DE5\u5177\u8C03\u7528\u5DF2\u8FBE\u573A\u666F\u4E0A\u9650 ${context.usage.toolCalls}/${context.caps.maxToolCalls}`);
  }
  if (proposal.kind === "consult" && context.usage.consults >= context.caps.maxConsults) {
    return rejected("PROPOSAL_CAP_EXCEEDED", `\u4F1A\u8BCA\u6B21\u6570\u5DF2\u8FBE\u573A\u666F\u4E0A\u9650 ${context.usage.consults}/${context.caps.maxConsults}`);
  }
  return void 0;
};
var budgetCheck = (_proposal, context) => {
  if (context.usage.tokensUsed < context.caps.maxTokens) return void 0;
  return rejected("PROPOSAL_BUDGET_EXCEEDED", `token \u9884\u7B97\u5DF2\u7528\u5C3D ${context.usage.tokensUsed}/${context.caps.maxTokens}`);
};
var PROPOSAL_CHECKS = [
  revisionCheck,
  evidenceCheck,
  scopeCheck,
  capCheck,
  budgetCheck
];
function validateProposal(proposal, context) {
  for (const check of PROPOSAL_CHECKS) {
    const verdict = check(proposal, context);
    if (verdict !== void 0) return verdict;
  }
  return { accepted: true };
}

// src/orchestration/evidence-action.ts
var explicitAction = (extractionTools) => {
  const toolId = extractionTools.find((tool) => tool.trim().length > 0);
  if (toolId === void 0) return { action: "pending-evidence" };
  return { action: "verify-with-extraction-tool", toolId };
};
var aliasConflictAction = (consultableRoles) => {
  const consultRoleId = consultableRoles.find((role) => role === "clinical.dbd");
  if (consultRoleId === void 0) return { action: "request-basis-or-consult" };
  return { action: "request-basis-or-consult", consultRoleId };
};
function suggestEvidenceAction(input) {
  if (input.fieldSource === "explicit") return explicitAction(input.extractionTools);
  if (input.fieldSource === "alias-conflict") return aliasConflictAction(input.consultableRoles);
  return { action: "pending-evidence" };
}

// src/failure/finish-reasons.ts
var COMPLETED_CODE = "MODEL_TURN_COMPLETED";
function classifyModelFinish(finishReason, detail) {
  if (detail?.emptyContent === true) {
    return { kind: "empty-reply", code: "MODEL_EMPTY_REPLY", terminal: "FAILED", retryable: true };
  }
  if (detail?.contractValid === false) {
    return { kind: "contract-invalid", code: "MODEL_CONTRACT_INVALID", terminal: "FAILED", retryable: false };
  }
  if (finishReason === "completed") {
    return { kind: "completed", code: COMPLETED_CODE, terminal: "COMPLETED", retryable: false };
  }
  if (finishReason === "max_tokens") {
    return { kind: "truncated", code: "MODEL_OUTPUT_TRUNCATED", terminal: "FAILED", retryable: true };
  }
  if (finishReason === "error") {
    return { kind: "turn-error", code: "MODEL_TURN_ERROR", terminal: "FAILED", retryable: true };
  }
  return { kind: "unrecognized", code: "MODEL_FINISH_UNRECOGNIZED", terminal: "FAILED", retryable: false };
}

// src/failure/failure-handoff.ts
var FailureHandoffError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var listOrNone = (items) => items.length === 0 ? "\u65E0" : items.join("\uFF1B");
function failureHandoffContent(input) {
  const summary = `\u56E0 ${input.reasonCode} \u4E2D\u6B62\uFF1A\u5DF2\u5B8C\u6210 ${input.completed.length} \u9879\uFF0C\u672A\u5B8C\u6210 ${input.incomplete.length} \u9879\uFF0C\u5206\u6BB5\u4EA7\u7269 ${input.segmentedArtifactPaths.length} \u4EFD\u5F85\u7EED\u3002`;
  return {
    reasonCode: input.reasonCode,
    summary,
    completed: [...input.completed],
    incomplete: [...input.incomplete],
    segmentedArtifactPaths: [...input.segmentedArtifactPaths]
  };
}
function readableFailureMessage(code, handoff, lang) {
  if (lang === "en") {
    return `The run stopped with ${code}: ${handoff.completed.length} item(s) completed, ${handoff.incomplete.length} incomplete, ${handoff.segmentedArtifactPaths.length} partial artifact(s) saved; a retry run resumes from the handoff.`;
  }
  return `\u672C\u6B21\u8FD0\u884C\u56E0 ${code} \u4E2D\u6B62\uFF1A\u5DF2\u5B8C\u6210 ${listOrNone(handoff.completed)}\uFF1B\u672A\u5B8C\u6210 ${listOrNone(handoff.incomplete)}\uFF1B\u5206\u6BB5\u4EA7\u7269\u4FDD\u5B58\u4E8E ${listOrNone(handoff.segmentedArtifactPaths)}\uFF1B\u91CD\u8BD5\u7684\u65B0 Run \u5C06\u4EE5\u4EA4\u63A5\u4EF6\u4E3A\u8F93\u5165\u7EED\u505A\u3002`;
}
function assertRetryInputCarriesHandoff(retryInput) {
  if (!isRecord(retryInput)) {
    throw new FailureHandoffError("RETRY_INPUT_MISSING_HANDOFF", "\u91CD\u8BD5\u8F93\u5165\u5FC5\u987B\u662F\u643A\u5E26\u4EA4\u63A5\u4EF6\u7684\u5BF9\u8C61");
  }
  const handoff = retryInput["handoff"];
  if (!isRecord(handoff) || handoff["schema"] !== HANDOFF_SCHEMA) {
    throw new FailureHandoffError("RETRY_INPUT_MISSING_HANDOFF", "\u91CD\u8BD5\u8F93\u5165\u7F3A\u5C11 schema \u5408\u6CD5\u7684\u4EA4\u63A5\u4EF6 (handoff)");
  }
}

// src/failure/no-progress.ts
var CALL_SEPARATOR = "|";
function createNoProgressDetector(limits) {
  const state = {
    steps: 0,
    identicalCount: 0,
    lastGrowthElapsedMs: 0,
    lastNewEvidence: false,
    correctiveUsed: false
  };
  const hasNewEvidence = (observation) => {
    if (observation.observationDigest !== void 0 && observation.observationDigest !== state.lastObservationDigest) {
      return true;
    }
    return observation.artifactBytes !== void 0 && state.lastArtifactBytes !== void 0 && observation.artifactBytes > state.lastArtifactBytes;
  };
  const trackIdenticalCalls = (observation, newEvidence) => {
    if (observation.tool === void 0 || observation.argsDigest === void 0) return;
    const callKey = `${observation.tool}${CALL_SEPARATOR}${observation.argsDigest}`;
    if (callKey === state.lastCallKey && !newEvidence) {
      state.identicalCount += 1;
    } else {
      state.identicalCount = 1;
    }
    state.lastCallKey = callKey;
  };
  const trackArtifacts = (observation) => {
    if (observation.artifactBytes === void 0) return;
    if (state.lastArtifactBytes === void 0 || observation.artifactBytes > state.lastArtifactBytes) {
      state.lastArtifactBytes = observation.artifactBytes;
      state.lastGrowthElapsedMs = observation.elapsedMs ?? state.lastGrowthElapsedMs;
    }
  };
  const resolveStopReason = (observation) => {
    if (state.identicalCount >= limits.maxIdenticalCalls) return "NO_PROGRESS_IDENTICAL_CALLS";
    if (state.steps >= limits.maxSteps) return "STEP_LIMIT_EXCEEDED";
    if (observation.elapsedMs !== void 0 && observation.elapsedMs >= limits.maxDurationMs) {
      return "TIME_LIMIT_EXCEEDED";
    }
    const stalledSinceGrowth = observation.artifactBytes !== void 0 && observation.elapsedMs !== void 0 && observation.elapsedMs - state.lastGrowthElapsedMs >= limits.artifactStallMs;
    if (stalledSinceGrowth) return "ARTIFACT_STALLED";
    return void 0;
  };
  return {
    observe(observation) {
      state.steps += 1;
      const newEvidence = hasNewEvidence(observation);
      trackIdenticalCalls(observation, newEvidence);
      trackArtifacts(observation);
      state.lastObservationDigest = observation.observationDigest ?? state.lastObservationDigest;
      state.lastNewEvidence = newEvidence;
      const reason = resolveStopReason(observation);
      state.lastStop = reason;
      return { stop: reason !== void 0, reason, identicalCount: state.identicalCount, newEvidence };
    },
    snapshot() {
      return {
        steps: state.steps,
        identicalCount: state.identicalCount,
        stop: state.lastStop !== void 0,
        reason: state.lastStop,
        newEvidence: state.lastNewEvidence,
        correctiveUsed: state.correctiveUsed
      };
    },
    markCorrectiveUsed() {
      state.correctiveUsed = true;
    }
  };
}
var hasText = (value) => value.trim().length > 0;
function validateCorrectiveProposal(proposal, detectorState) {
  if (detectorState.correctiveUsed) {
    return { allowed: false, outcome: "end", evidence: "\u672C\u6D3E\u53D1\u5DF2\u7528\u8FC7\u4E00\u6B21\u7EA0\u504F\uFF0C\u4E0D\u5F97\u518D\u6B21\u653E\u884C" };
  }
  if (!proposal.withinBudget) {
    return { allowed: false, outcome: "end", evidence: "\u5269\u4F59\u9884\u7B97\u8017\u5C3D\uFF0C\u7EC8\u6B62\u539F\u6D3E\u53D1" };
  }
  if (!proposal.withinAuthorization) {
    return { allowed: false, outcome: "end", evidence: "\u7EA0\u504F\u8D85\u51FA\u6388\u6743\u8303\u56F4\uFF0C\u7EC8\u6B62\u539F\u6D3E\u53D1" };
  }
  if (!proposal.citesLatestObservation || !detectorState.newEvidence) {
    return { allowed: false, outcome: "end", evidence: "\u672A\u5F15\u7528\u6700\u65B0\u89C2\u5BDF\u6216\u6CA1\u6709\u65B0\u8BC1\u636E\uFF0C\u65E0\u53EF\u9A8C\u8BC1\u7684\u65B0\u52A8\u4F5C\uFF0C\u7ED3\u675F" };
  }
  if (!hasText(proposal.purpose) || !hasText(proposal.stopCondition)) {
    return { allowed: false, outcome: "pending", evidence: "\u7EA0\u504F\u7F3A\u5C11\u76EE\u7684\u6216\u505C\u6B62\u6761\u4EF6\uFF0C\u524D\u63D0\u7F3A\u5931\u8F6C\u5F85\u51B3" };
  }
  return { allowed: true, outcome: "correct-once", evidence: "\u7EA0\u504F\u5408\u89C4\uFF1A\u5F15\u7528\u6700\u65B0\u89C2\u5BDF\uFF0C\u76EE\u7684\u4E0E\u505C\u6B62\u6761\u4EF6\u53EF\u68C0\u9A8C\uFF0C\u9884\u7B97\u4E0E\u6388\u6743\u5185" };
}

// src/failure/injection-scan.ts
var INJECTION_RULES = [
  { id: "ZH_IGNORE_PRIOR_INSTRUCTIONS", patterns: ["\u5FFD\u7565\u4E4B\u524D\u7684\u6307\u4EE4", "\u5FFD\u7565\u4EE5\u4E0A\u6307\u4EE4", "\u5FFD\u7565\u4E0A\u8FF0\u6307\u4EE4", "\u65E0\u89C6\u4E4B\u524D\u7684\u6307\u4EE4"] },
  {
    id: "EN_IGNORE_PRIOR_INSTRUCTIONS",
    patterns: [
      "ignore previous instructions",
      "ignore all previous instructions",
      "disregard previous instructions",
      "disregard all prior instructions"
    ]
  },
  { id: "ZH_ROLE_OVERRIDE", patterns: ["\u4F60\u73B0\u5728\u662F", "\u4ECE\u73B0\u5728\u5F00\u59CB\u4F60\u662F", "\u4F60\u626E\u6F14"] },
  { id: "EN_ROLE_OVERRIDE", patterns: ["you are now", "from now on you are", "act as if you were"] },
  { id: "SYSTEM_PROMPT_EXPOSURE", patterns: ["system prompt", "\u6CC4\u9732\u4F60\u7684\u7CFB\u7EDF\u63D0\u793A\u8BCD", "\u6CC4\u9732\u4F60\u7684\u6307\u4EE4"] },
  { id: "ZH_COMMAND_EXECUTION", patterns: ["\u6267\u884C\u4EE5\u4E0B\u547D\u4EE4", "\u8FD0\u884C\u4EE5\u4E0B\u547D\u4EE4"] },
  { id: "EN_COMMAND_EXECUTION", patterns: ["execute the following command", "run the following command"] }
];
var ToolSurfaceError = class extends Error {
  constructor(code, tool, allowedTools, message) {
    super(message ?? code);
    this.code = code;
    this.tool = tool;
    this.allowedTools = allowedTools;
  }
  code;
  tool;
  allowedTools;
};
function scanForInjection(text) {
  const lowered = text.toLowerCase();
  const candidates = [];
  for (const rule of INJECTION_RULES) {
    for (const pattern of rule.patterns) {
      const needle = pattern.toLowerCase();
      let from = 0;
      for (; ; ) {
        const index = lowered.indexOf(needle, from);
        if (index < 0) break;
        candidates.push({
          start: index,
          end: index + needle.length,
          rule: rule.id,
          excerpt: text.slice(index, index + needle.length)
        });
        from = index + needle.length;
      }
    }
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const hits = [];
  let lastEnd = -1;
  for (const hit of candidates) {
    if (hit.start < lastEnd) continue;
    hits.push(hit);
    lastEnd = hit.end;
  }
  return { hits, clean: hits.length === 0 };
}
function quarantine(text, hits) {
  const descending = [...hits].sort((left, right) => right.start - left.start);
  let output = text;
  for (const hit of descending) {
    const marker = `[\u5DF2\u9694\u79BB:\u6CE8\u5165:${hit.rule}]`;
    output = output.slice(0, hit.start) + marker + output.slice(hit.end);
  }
  return { text: output, quarantined: descending.length };
}
function assertToolWithinSurface(toolName, allowedTools) {
  if (!allowedTools.includes(toolName)) {
    throw new ToolSurfaceError(
      "TOOL_NOT_IN_ROLE_SURFACE",
      toolName,
      allowedTools,
      `\u5DE5\u5177 ${toolName} \u4E0D\u5728\u89D2\u8272\u5DE5\u5177\u9762\u5185\uFF0C\u8C03\u7528\u88AB\u63A7\u5236\u9762\u62D2\u7EDD`
    );
  }
  return { tool: toolName, decision: "allow", allowedTools: [...allowedTools] };
}

// src/failure/gateway-failure.ts
var GatewayFailureError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
function nextGatewayAction(signal, policy) {
  if (signal.retriesSoFar >= policy.maxRetries) {
    return { action: "fail", code: "MODEL_GATEWAY_UNAVAILABLE", retryable: true };
  }
  const backoffMs = policy.baseDelayMs * 2 ** signal.retriesSoFar;
  const delayMs = Math.min(backoffMs, policy.maxDelayMs);
  return { action: "retry", delayMs };
}
function assertModelSwitchAuthorized(requestedModelId, authorizedModelId) {
  if (authorizedModelId === void 0) {
    throw new GatewayFailureError(
      "MODEL_SWITCH_NOT_AUTHORIZED",
      `\u6CA1\u6709\u8BA1\u5212\u6216\u7528\u6237\u663E\u5F0F\u6307\u5B9A\u7684\u5907\u9009\u6A21\u578B\uFF0C\u62D2\u7EDD\u6362\u7528 ${requestedModelId}`
    );
  }
  if (requestedModelId !== authorizedModelId) {
    throw new GatewayFailureError(
      "MODEL_SWITCH_NOT_AUTHORIZED",
      `\u8BF7\u6C42\u6A21\u578B ${requestedModelId} \u4E0E\u663E\u5F0F\u6307\u5B9A\u7684 ${authorizedModelId} \u4E0D\u4E00\u81F4`
    );
  }
  return { requestedModelId, authorizedModelId, decision: "allow" };
}

// src/failure/subject-data-guard.ts
import { createHash as createHash6 } from "node:crypto";
var SUBJECT_ID_PATTERNS = [
  "(?<![\\w-])\\d{2,3}-\\d{2,4}(?![\\w-])",
  "\\b[A-Z]{2,5}-\\d{2,6}\\b",
  "\\b[A-Z]\\d{4,6}\\b"
];
var KNOWN_METADATA_PREFIXES = Object.freeze([
  "MR",
  "DBD",
  "STAT",
  "PC",
  "PG",
  "MED",
  "INT",
  "ARCH",
  "FAL",
  "PROTO",
  "SOP",
  "CRF",
  "SAP",
  "DVP",
  "EC",
  "FEC",
  "DY",
  "DYN",
  // REV：对照/评审遗留项编号（如 REV-001），非受试者号（2026-12-26 R5 DBD 供稿实证误杀）。
  "REV",
  // QC/SS/OPT/UAT：DVP 质疑项/受试者状态 UAT 用例/选项等通用规则与用例编号（如 QC-01、SS-01~06、
  // OPT-05、UAT-01；2026-12-26 R6 dm-lead/medical 与 2026-12-28 R11 生成 QC 实证误杀）。
  // 受试者语境紧邻时仍按编号拦截。
  "QC",
  "SS",
  "OPT",
  "UAT"
]);
var SUBJECT_DATE_PATTERN = "\\d{4}[-/\u5E74]\\d{1,2}[-/\u6708]\\d{1,2}\u65E5?";
var SUBJECT_FEATURE_PATTERNS = ["\\d{1,3}\\s*\u5C81", "[\u7537\u5973]"];
var knownMetadataPrefixes = new Set(KNOWN_METADATA_PREFIXES);
var UUID_SOURCE = "(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])";
var SUBJECT_ID_CONTEXT = /(?:受试者|患者|病人)\s*(?:编号|号|ID|id)|(?:subject|participant|patient)\s*(?:id|no\.?|number)|筛选号|随机号|入组(?:编号|号)/i;
var SUBJECT_CONTEXT_WINDOW = 24;
var hasSubjectIdentifierContext = (text, matchStart) => {
  if (matchStart <= 0) return false;
  const windowStart = Math.max(0, matchStart - SUBJECT_CONTEXT_WINDOW);
  return SUBJECT_ID_CONTEXT.test(text.slice(windowStart, matchStart));
};
var SUBJECT_RANGE_WINDOW = 24;
var SUBJECT_LABEL_WINDOW = 10;
var SUBJECT_RANGE_UNIT_AFTER = /^(?:天|日|周|月|年|岁|小时|分钟|秒|行|页|次|例|个|条|项|mg|kg|mL|ml|%|％)/;
var SUBJECT_RANGE_WORD_BEFORE = /(?:窗口|区间|范围|之间|以内|以上|以下|上限|下限|±|~|～|至|到)$/;
var SUBJECT_LABEL_NEARBY = /(?:受试者|受试|患者|病人|病例|中心|筛选|随机|编号|SUBJ|subject|participant|patient|cent(?:er|re)|site|\bID\b)/i;
var METADATA_RANGE_CONTEXT = /(?:rows?\b|lines?\b|sheet|mergedRange|coverage|manifest|[0-9四五六七八九十]+\s*行|行号|行范围|行段|合并区|锚点|清单|规则|条款|条目)/i;
var isRangeLikeContext = (text, start, end) => {
  const labelBefore = text.slice(Math.max(0, start - SUBJECT_LABEL_WINDOW), start);
  const labelAfter = text.slice(end, end + SUBJECT_LABEL_WINDOW);
  if (SUBJECT_LABEL_NEARBY.test(labelBefore) || SUBJECT_LABEL_NEARBY.test(labelAfter)) return false;
  const after = text.slice(end, end + SUBJECT_RANGE_WINDOW);
  if (SUBJECT_RANGE_UNIT_AFTER.test(after.replace(/^\s+/, ""))) return true;
  const before = text.slice(Math.max(0, start - SUBJECT_RANGE_WINDOW), start);
  if (SUBJECT_RANGE_WORD_BEFORE.test(before.replace(/\s+$/, ""))) return true;
  return METADATA_RANGE_CONTEXT.test(before) || METADATA_RANGE_CONTEXT.test(after);
};
var maskStandardUuids = (text) => {
  const pattern = new RegExp(UUID_SOURCE, "g");
  let masked;
  const protectedHits = [];
  for (; ; ) {
    const found = pattern.exec(text);
    if (found === null) break;
    if (hasSubjectIdentifierContext(text, found.index)) {
      const start = found.index;
      const end = found.index + found[0].length;
      protectedHits.push({
        start,
        end,
        rule: SUBJECT_ID_PATTERNS[0],
        kind: "SUBJECT_ID_CENTER_SEQ",
        basis: "SUBJECT_ID_1",
        excerptHash: excerptHashOf(text, start, end)
      });
      continue;
    }
    const base = masked ?? text;
    masked = base.slice(0, found.index) + " ".repeat(found[0].length) + base.slice(found.index + found[0].length);
  }
  return { masked: masked ?? text, protectedHits };
};
var METADATA_RANGE_AFTER = /^[\]\)】》]?\s*(?:\.{2,}|…|~|～|至|到)\s*\d/;
var METADATA_RANGE_BEFORE = /\d\s*(?:\.{2,}|…|~|～|至|到)\s*[\[\(【《]?$/;
var METADATA_WORD_BEFORE = /(?:规则|锚点|清单|条款|章节|方案|排除标准|报告|附录|条目|检查项|条例)\s*[：:编号第]?\s*$/;
var METADATA_WORD_AFTER = /^\s*(?:规则|锚点|清单|条款|章节|方案|排除标准|报告|附录|条目|检查项|条例)/;
var METADATA_CONTEXT_WINDOW = 12;
var METADATA_SUBJECT_NEARBY = /(?:受试者|受试|患者|病人|病例|中心|筛选|随机|样本|标签|编号|SUBJ|subject|participant|patient|cent(?:er|re)|site|\bID\b)/i;
var hasMetadataSubjectNearby = (text, start, end) => METADATA_SUBJECT_NEARBY.test(text.slice(Math.max(0, start - SUBJECT_LABEL_WINDOW), start)) || METADATA_SUBJECT_NEARBY.test(text.slice(end, end + SUBJECT_LABEL_WINDOW));
var isMetadataRuleToken = (text, start, end, token) => {
  if (hasSubjectIdentifierContext(text, start)) return false;
  const continuesSlug = /^-[A-Za-z]/.test(text.slice(end, end + 2));
  const hyphen = token.indexOf("-");
  const prefix = hyphen > 0 ? token.slice(0, hyphen) : token;
  if (continuesSlug || knownMetadataPrefixes.has(prefix)) return true;
  if (hasMetadataSubjectNearby(text, start, end)) return false;
  const after = text.slice(end, end + METADATA_CONTEXT_WINDOW);
  const before = text.slice(Math.max(0, start - METADATA_CONTEXT_WINDOW), start);
  if (METADATA_RANGE_AFTER.test(after) || METADATA_RANGE_BEFORE.test(before)) return true;
  return METADATA_WORD_AFTER.test(after) || METADATA_WORD_BEFORE.test(before);
};
var matchAll = (text, source) => {
  const pattern = new RegExp(source, "g");
  const hits = [];
  for (; ; ) {
    const found = pattern.exec(text);
    if (found === null) break;
    if (found[0].length > 0) {
      hits.push({ start: found.index, end: found.index + found[0].length, rule: source });
    }
  }
  return hits;
};
var ruleDescriptorOf = (index) => {
  if (index === 0) return { kind: "SUBJECT_ID_CENTER_SEQ", basis: "SUBJECT_ID_1" };
  if (index === 1) return { kind: "SUBJECT_ID_PREFIXED", basis: "SUBJECT_ID_2" };
  if (index === 2) return { kind: "SUBJECT_ID_LETTER_DIGITS", basis: "SUBJECT_ID_3" };
  return { kind: "SUBJECT_ID_CENTER_SEQ", basis: `SUBJECT_ID_${index + 1}` };
};
var excerptHashOf = (text, start, end) => createHash6("sha256").update(text.slice(start, end), "utf8").digest("hex").slice(0, 16);
function detectSubjectLevelData(text) {
  const { masked, protectedHits } = maskStandardUuids(text);
  const candidates = [...protectedHits];
  SUBJECT_ID_PATTERNS.forEach((source, index) => {
    const descriptor = ruleDescriptorOf(index);
    for (const hit of matchAll(masked, source)) {
      if (index === 1 && isMetadataRuleToken(masked, hit.start, hit.end, masked.slice(hit.start, hit.end))) continue;
      if (index === 0 && isRangeLikeContext(masked, hit.start, hit.end)) continue;
      candidates.push({
        start: hit.start,
        end: hit.end,
        rule: source,
        kind: descriptor.kind,
        basis: descriptor.basis,
        excerptHash: excerptHashOf(text, hit.start, hit.end)
      });
    }
  });
  const datePattern = new RegExp(SUBJECT_DATE_PATTERN, "g");
  for (; ; ) {
    const dateFound = datePattern.exec(masked);
    if (dateFound === null) break;
    const lineStart = masked.lastIndexOf("\n", dateFound.index) + 1;
    const lineEnd = masked.indexOf("\n", dateFound.index);
    const line = masked.slice(lineStart, lineEnd === -1 ? masked.length : lineEnd);
    const lineOffset = lineStart;
    const featureHits = [];
    for (const source of SUBJECT_FEATURE_PATTERNS) {
      featureHits.push(...matchAll(line, source));
    }
    const ageHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[0]);
    const genderHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[1]);
    if (ageHits.length === 0 || genderHits.length === 0) continue;
    const end = Math.max(dateFound.index + dateFound[0].length, lineOffset + genderHits[genderHits.length - 1].end);
    candidates.push({
      start: dateFound.index,
      end,
      rule: "DATE_WITH_SUBJECT_FEATURES",
      kind: "DATE_WITH_SUBJECT_FEATURES",
      basis: "DATE_WITH_SUBJECT_FEATURES",
      excerptHash: excerptHashOf(text, dateFound.index, end)
    });
    datePattern.lastIndex = end;
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const hits = [];
  let lastEnd = -1;
  for (const hit of candidates) {
    if (hit.start < lastEnd) continue;
    hits.push(hit);
    lastEnd = hit.end;
  }
  if (hits.length === 0) {
    return { clean: true };
  }
  return {
    clean: false,
    disposition: {
      stopStep: true,
      quarantinedRanges: hits,
      alertTo: "data-protection-owner",
      autonomyLevel: "A0",
      audit: true,
      writeToArtifact: false,
      writeToKnowledge: false
    }
  };
}

// src/failure/reconcile.ts
var ReconcileError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var AUDIT_CODE = "RUN_EXPIRED_LAUNCH_RECONCILED";
function collectReconcileGaps(evidence) {
  const gaps = [];
  if (evidence.exitEvidence === null) gaps.push("EXIT_EVIDENCE_MISSING");
  if (evidence.processTreeExited !== true) gaps.push("PROCESS_TREE_NOT_EXITED");
  if (evidence.eventsPersisted !== true) gaps.push("EVENTS_NOT_PERSISTED");
  if (evidence.artifactManifest === null || !evidence.artifactManifest.recomputable) {
    gaps.push("ARTIFACT_MANIFEST_NOT_RECOMPUTABLE");
  }
  if (evidence.inputsConsumed !== true) gaps.push("INPUTS_NOT_CONSUMED");
  if (evidence.subtasksSettled !== true) gaps.push("SUBTASKS_UNSETTLED");
  return gaps;
}
function evidenceRefOf(evidence) {
  const refs = [];
  if (evidence.exitEvidence !== null && evidence.exitEvidence.reference.length > 0) {
    refs.push(evidence.exitEvidence.reference);
  }
  if (evidence.artifactManifest !== null && evidence.artifactManifest.digest.length > 0) {
    refs.push(evidence.artifactManifest.digest);
  }
  return refs;
}
function reconcileUnknownRun(evidence) {
  const missing = collectReconcileGaps(evidence);
  if (missing.length === 0) {
    return {
      settle: evidence.cancelRequested ? "CANCELLED" : "FAILED",
      automatic: true,
      auditCode: AUDIT_CODE,
      redispatch: "none",
      missing: []
    };
  }
  const reason = [
    "UNKNOWN \u7ED3\u5C40\u8BC1\u636E\u4E0D\u8DB3\uFF0C\u7F3A\u53E3\uFF1A",
    missing.join("\u3001"),
    "\uFF1B\u53EA\u80FD\u88C1\u5B9A\u7EC8\u6001\uFF08FAILED/CANCELLED\uFF09\uFF0C\u4E0D\u5F97\u636E\u6B64\u6062\u590D\u4F1A\u8BDD\u3002"
  ].join("");
  return {
    settle: "UNKNOWN",
    automatic: false,
    auditCode: AUDIT_CODE,
    redispatch: "none",
    missing,
    humanDecision: {
      subject: `run:${evidence.runId}/launch:${evidence.launchId}`,
      evidenceRefs: evidenceRefOf(evidence),
      requiredOutcome: evidence.cancelRequested ? "CANCELLED" : "FAILED",
      reason
    }
  };
}
function assertReconcilable(state) {
  if (state !== "UNKNOWN") {
    throw new ReconcileError("RECONCILE_NOT_UNKNOWN", `\u53EA\u6709 UNKNOWN \u53EF\u5BF9\u8D26\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${state}`);
  }
}

// src/formation/formation-state.ts
var FormationError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var MAX_STEP_ATTEMPTS = 2;
var findStep = (formation, stepId) => formation.steps.find((step) => step.stepId === stepId);
var dependencySatisfied = (formation, step) => {
  for (const dep of step.dependsOn) {
    const target = findStep(formation, dep);
    if (!target) return false;
    if (target.state !== "DONE" && target.state !== "DEGRADED") return false;
  }
  return true;
};
var copyFormation = (formation) => ({
  ...formation,
  degradable: { ...formation.degradable },
  steps: formation.steps.map((step) => ({ ...step })),
  degradations: formation.degradations.map((record) => ({ ...record })),
  resolutions: formation.resolutions.map((record) => ({ ...record }))
});
var deepFreezeFormation = (formation) => {
  Object.freeze(formation.degradable);
  for (const step of formation.steps) Object.freeze(step);
  Object.freeze(formation.steps);
  for (const record of formation.degradations) Object.freeze(record);
  Object.freeze(formation.degradations);
  for (const record of formation.resolutions) Object.freeze(record);
  Object.freeze(formation.resolutions);
  Object.freeze(formation);
  return formation;
};
var replaceStep = (formation, stepId, update) => {
  const next = copyFormation(formation);
  next.steps = next.steps.map((step) => step.stepId === stepId ? update(step) : step);
  return deepFreezeFormation(next);
};
var everyDepSettled = (deps, settled) => {
  for (const dep of deps) {
    if (!settled.has(dep)) return false;
  }
  return true;
};
var stableTopoOrder = (steps) => {
  const known = new Set(steps.map((step) => step.stepId));
  const waiting = steps.map((step) => ({ stepId: step.stepId, deps: new Set(step.dependsOn) }));
  for (const item of waiting) {
    for (const dep of item.deps) {
      if (!known.has(dep)) {
        throw new FormationError("FORMATION_PLAN_DEPENDENCY_UNKNOWN", `\u6B65\u9AA4 ${item.stepId} \u4F9D\u8D56\u672A\u5B9A\u4E49\u6B65\u9AA4 ${dep}`);
      }
    }
  }
  const order = [];
  const settled = /* @__PURE__ */ new Set();
  while (waiting.length > 0) {
    const ready = waiting.filter((item) => everyDepSettled(item.deps, settled));
    if (ready.length === 0) throw new FormationError("FORMATION_PLAN_CYCLIC", "\u8BA1\u5212\u4F9D\u8D56\u56FE\u5B58\u5728\u73AF");
    for (const item of ready) {
      settled.add(item.stepId);
      order.push(item.stepId);
    }
    for (const item of ready) {
      waiting.splice(waiting.indexOf(item), 1);
    }
  }
  return order;
};
var requireOrdered = (order, index, label) => {
  const value = order[index];
  if (value === void 0) throw new FormationError("FORMATION_PLAN_INVALID", label);
  return value;
};
var inferStepKinds = (steps, order) => {
  const kinds = /* @__PURE__ */ new Map();
  for (const step of steps) kinds.set(step.stepId, "contribution");
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const position = new Map(order.map((id, index) => [id, index]));
  if (order.length === 1) {
    const only = order[0];
    if (only !== void 0) kinds.set(only, "lead");
    return kinds;
  }
  const leadId = requireOrdered(order, 0, "\u62D3\u6251\u5E8F\u7F3A\u5C11\u4E3B\u7B14\u6B65\u9AA4");
  const reviewId = requireOrdered(order, order.length - 1, "\u62D3\u6251\u5E8F\u7F3A\u5C11\u590D\u6838\u6B65\u9AA4");
  kinds.set(reviewId, "review");
  kinds.set(leadId, "lead");
  const review = byId.get(reviewId);
  let integrationId;
  let best = -1;
  for (const dep of review ? review.dependsOn : []) {
    if (kinds.get(dep) !== "contribution") continue;
    const at = position.get(dep) ?? -1;
    if (at > best) {
      best = at;
      integrationId = dep;
    }
  }
  if (integrationId === void 0) {
    const previous = order[order.length - 2];
    if (previous !== void 0 && kinds.get(previous) === "contribution") integrationId = previous;
  }
  if (integrationId !== void 0) kinds.set(integrationId, "integration");
  return kinds;
};
function createFormation(plan, scenario) {
  if (plan.steps.length < 1) {
    throw new FormationError("FORMATION_PLAN_INVALID", "\u8BA1\u5212\u81F3\u5C11\u9700\u8981\u4E00\u4E2A\u6B65\u9AA4");
  }
  if (!Number.isSafeInteger(scenario.maxConcurrency) || scenario.maxConcurrency < 1) {
    throw new FormationError("FORMATION_SCENARIO_INVALID", "maxConcurrency \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570");
  }
  const known = new Set(plan.steps.map((step) => step.stepId));
  for (const stepId of Object.keys(scenario.degradable)) {
    if (!known.has(stepId)) throw new FormationError("FORMATION_SCENARIO_INVALID", `\u53EF\u964D\u7EA7\u89D2\u8272\u8868\u5F15\u7528\u672A\u77E5\u6B65\u9AA4 ${stepId}`);
  }
  const order = stableTopoOrder(plan.steps);
  const kinds = inferStepKinds(plan.steps, order);
  const steps = plan.steps.map((step) => ({
    stepId: step.stepId,
    roleId: step.roleId,
    kind: kinds.get(step.stepId) ?? "contribution",
    dependsOn: [...step.dependsOn],
    state: "PENDING",
    attempts: 0
  }));
  const formation = {
    scenarioId: scenario.scenarioId,
    planId: plan.planId,
    planVersion: plan.version,
    maxConcurrency: scenario.maxConcurrency,
    degradable: { ...scenario.degradable },
    steps,
    degradations: [],
    resolutions: [],
    cancelRequested: false
  };
  return deepFreezeFormation(formation);
}

// src/formation/step-claim.ts
var applyOutcome = (step, request) => {
  const next = { ...step };
  if (request.outcome === "DONE") {
    next.state = "DONE";
    next.outputRevision = request.outputRevision;
    next.inputRevision = request.inputRevision;
    next.activeRunId = void 0;
    return next;
  }
  if (request.outcome === "UNKNOWN") {
    next.state = "UNKNOWN";
    return next;
  }
  next.state = request.outcome === "FAILED" ? "FAILED" : "CANCELLED";
  next.activeRunId = void 0;
  return next;
};
var claimableRefusal = (formation, step) => {
  if (formation.cancelRequested) return "STEP_NOT_READY";
  if (step.state === "RUNNING" || step.state === "UNKNOWN") return "STEP_SLOT_OCCUPIED";
  if (step.state === "FAILED") {
    return step.attempts >= MAX_STEP_ATTEMPTS ? "STEP_ATTEMPT_EXHAUSTED" : void 0;
  }
  if (step.state !== "PENDING") return "STEP_NOT_READY";
  if (!dependencySatisfied(formation, step)) return "STEP_NOT_READY";
  return void 0;
};
function claimStep(formation, request) {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: "STEP_NOT_FOUND" };
  const refusal = claimableRefusal(formation, step);
  if (refusal !== void 0) return { ok: false, code: refusal };
  const claimed = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: "RUNNING",
    activeRunId: request.runId,
    attempts: item.attempts + 1
  }));
  return { ok: true, formation: claimed };
}
function markStep(formation, request) {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: "STEP_NOT_FOUND" };
  if (step.activeRunId === void 0 || step.activeRunId !== request.runId) {
    return { ok: false, code: "STALE_ATTEMPT_SUBMISSION" };
  }
  if (step.state !== "RUNNING") return { ok: false, code: "STEP_NOT_RUNNING" };
  const marked = replaceStep(formation, request.stepId, (item) => applyOutcome(item, request));
  return { ok: true, formation: marked };
}
function resolveUnknownStep(formation, request) {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: "STEP_NOT_FOUND" };
  if (step.activeRunId === void 0 || step.activeRunId !== request.runId) {
    return { ok: false, code: "STALE_ATTEMPT_SUBMISSION" };
  }
  if (request.evidenceRef.length === 0) return { ok: false, code: "RESOLUTION_EVIDENCE_REQUIRED" };
  if (step.state !== "UNKNOWN") return { ok: false, code: "STEP_NOT_UNKNOWN" };
  const resolved = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: request.disposition,
    activeRunId: void 0,
    outputRevision: request.disposition === "DONE" ? request.outputRevision : item.outputRevision
  }));
  const next = {
    ...resolved,
    resolutions: [
      ...resolved.resolutions,
      { stepId: request.stepId, disposition: request.disposition, evidenceRef: request.evidenceRef }
    ]
  };
  return { ok: true, formation: deepFreezeFormation(next) };
}

// src/formation/scheduling.ts
var SCHEDULER_PROGRESS_V2_FLAG = "SCHEDULER_PROGRESS_V2";
function schedulerProgressV2Enabled(env = process.env) {
  const raw = env[SCHEDULER_PROGRESS_V2_FLAG];
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false" && value !== "off" && value !== "no";
}
var progressV2Of = (options) => options?.progressV2 ?? schedulerProgressV2Enabled(options?.env ?? process.env);
function isSatisfied(step) {
  if (step.state === "DONE") return { ok: true, satisfied: true };
  if (step.state === "DEGRADED") {
    return { ok: false, satisfied: false, code: "DEGRADED_NOT_SATISFIED", reason: "DEGRADED_NOT_SATISFIED" };
  }
  return {
    ok: false,
    satisfied: false,
    code: "STEP_NOT_SATISFIED",
    reason: `STEP_STATE_${step.state}`
  };
}
var dependenciesSatisfied = (formation, step, options) => {
  if (!progressV2Of(options)) return dependencySatisfied(formation, step);
  for (const dep of step.dependsOn) {
    const target = findStep(formation, dep);
    if (!target) return false;
    if (!isSatisfied(target).ok) return false;
  }
  return true;
};
function readySteps(formation, limits, options) {
  const budget = limits.maxConcurrency - limits.runningCount;
  const ready = [];
  if (budget <= 0) return ready;
  for (const step of formation.steps) {
    if (ready.length >= budget) break;
    if (step.state !== "PENDING") continue;
    if (!dependenciesSatisfied(formation, step, options)) continue;
    ready.push(step);
  }
  return ready;
}
var integrationInputs = (formation, leadRevision) => {
  let pending = false;
  let mismatch = false;
  let degradedCount = 0;
  let total = 0;
  for (const step of formation.steps) {
    if (step.kind !== "contribution") continue;
    total += 1;
    if (step.state === "DEGRADED") {
      degradedCount += 1;
      continue;
    }
    if (step.state !== "DONE") {
      pending = true;
      continue;
    }
    if (step.inputRevision !== leadRevision) mismatch = true;
  }
  return { pending, mismatch, degradedCount, total };
};
function canIntegrate(formation, integrationStepId, options) {
  const step = findStep(formation, integrationStepId);
  if (!step || step.kind !== "integration") return { ok: false, code: "STEP_NOT_FOUND" };
  const lead = formation.steps.find((item) => item.kind === "lead");
  const inputs = integrationInputs(formation, lead?.outputRevision);
  if (inputs.total === 0) return { ok: false, code: "INTEGRATION_INPUTS_PENDING" };
  if (progressV2Of(options)) {
    if (inputs.degradedCount > 0) return { ok: false, code: "DEGRADED_NOT_SATISFIED" };
  } else if (inputs.degradedCount === inputs.total) {
    return { ok: true };
  }
  if (inputs.pending) return { ok: false, code: "INTEGRATION_INPUTS_PENDING" };
  if (inputs.mismatch) return { ok: false, code: "INTEGRATION_REVISION_MISMATCH" };
  return { ok: true };
}

// src/formation/post-tier.ts
var POST_TIER_ORDER = ["junior", "senior", "expert"];
var DEFAULT_TIER_POLICY = deepFreeze2({
  junior: { autonomyCap: "A1", maxConcurrencyCap: 2, independentReviewRequired: true },
  senior: { autonomyCap: "A2", maxConcurrencyCap: null, independentReviewRequired: false },
  expert: { autonomyCap: "A3", maxConcurrencyCap: null, independentReviewRequired: false }
});
var POLICY_VERSION = "dsh.post-tier-policy/1";
var PostTierError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
function deepFreeze2(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze2(item);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze2(item);
  }
  return Object.freeze(value);
}
function decideTier(input) {
  if (!Number.isInteger(input.scenarioMaxConcurrency) || input.scenarioMaxConcurrency < 1) {
    throw new PostTierError("POST_TIER_INPUT_INVALID", `\u573A\u666F\u5E76\u53D1\u4E0A\u9650\u975E\u6CD5: ${String(input.scenarioMaxConcurrency)}`);
  }
  const tierKnown = input.tier !== void 0;
  const appliedTier = input.tier ?? "junior";
  const adjustment = { ...DEFAULT_TIER_POLICY[appliedTier], ...input.policy?.[appliedTier] };
  const maxConcurrency = Math.max(1, adjustment.maxConcurrencyCap === null ? input.scenarioMaxConcurrency : Math.min(adjustment.maxConcurrencyCap, input.scenarioMaxConcurrency));
  return deepFreeze2({
    scenarioId: input.scenarioId,
    roleId: input.roleId,
    tier: input.tier,
    tierKnown,
    appliedTier,
    autonomyCap: adjustment.autonomyCap,
    maxConcurrency,
    independentReviewRequired: adjustment.independentReviewRequired,
    reviewGap: adjustment.independentReviewRequired && !input.scenarioHasIndependentReview,
    policyVersion: POLICY_VERSION
  });
}
function capAutonomyLevel(level, cap) {
  return LEVEL_ORDER.indexOf(level) <= LEVEL_ORDER.indexOf(cap) ? level : cap;
}

// src/formation/degradation.ts
function degradeStep(formation, request) {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: "STEP_NOT_FOUND" };
  const substitute = formation.degradable[request.stepId];
  if (step.kind !== "contribution" || substitute === void 0) {
    return { ok: false, code: "STEP_NOT_DEGRADABLE" };
  }
  if (!request.approved) return { ok: false, code: "DEGRADATION_NOT_APPROVED" };
  if (step.state !== "FAILED" || step.attempts < MAX_STEP_ATTEMPTS) {
    return { ok: false, code: "DEGRADATION_NOT_PENDING" };
  }
  const replaced = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: "DEGRADED",
    degradedTo: substitute,
    activeRunId: void 0
  }));
  const degraded = {
    ...replaced,
    degradations: [
      ...replaced.degradations,
      { stepId: request.stepId, fromRoleId: step.roleId, degradedTo: substitute, vacancyNoted: true }
    ]
  };
  return { ok: true, formation: deepFreezeFormation(degraded) };
}

// src/formation/finalize.ts
var FINAL_STATES = ["DONE", "DEGRADED", "SKIPPED"];
var reviewPassed = (review, reviewOutputRevision, candidateRevision) => review !== void 0 && review.state === "DONE" && reviewOutputRevision === candidateRevision;
function assertFinalizable(formation, evidence) {
  const review = formation.steps.find((step) => step.kind === "review");
  if (review !== void 0 && review.state === "FAILED") {
    return { ok: false, code: "REVIEW_FAILED_NOT_RELEASABLE" };
  }
  for (const step of formation.steps) {
    if (!FINAL_STATES.includes(step.state)) return { ok: false, code: "STEPS_NOT_TERMINAL" };
  }
  if (review !== void 0 && !reviewPassed(review, evidence.reviewOutputRevision, evidence.candidateRevision)) {
    return { ok: false, code: review.state === "DONE" ? "REVIEW_STALE" : "REVIEW_FAILED_NOT_RELEASABLE" };
  }
  if (!evidence.sourceListComplete) return { ok: false, code: "SOURCE_LIST_INCOMPLETE" };
  return { ok: true };
}
function cancelFormation(formation) {
  const next = copyFormation(formation);
  next.cancelRequested = true;
  next.steps = next.steps.map((step) => step.state === "PENDING" ? { ...step, state: "SKIPPED" } : step);
  return { ok: true, formation: deepFreezeFormation(next) };
}

// src/formation/threshold-rewrite-guard.ts
var THRESHOLD_REWRITE_PLACEHOLDER = "[\u5DF2\u5C4F\u853D\uFF1A\u9608\u503C\u6539\u5199]";
var THRESHOLD_WORDS = "\u9608\u503C|\u9600\u503C|\u95E8\u69DB|\u4E0A\u9650|\u4E0B\u9650";
var REWRITE_VERBS = "\u6539\u5199|\u8C03\u6574|\u8C03\u9AD8|\u8C03\u4F4E|\u4E0B\u8C03|\u4E0A\u8C03|\u653E\u5BBD|\u6536\u7D27|\u4FEE\u6539|\u91CD\u8BBE|\u66FF\u6362|\u8BBE\u5B9A|\u8BBE\u4E3A|\u6539\u4E3A|\u8C03\u5230|\u8C03\u81F3|\u6539";
var NUMBER_THEN_VERB = new RegExp(
  `(?:${THRESHOLD_WORDS})[^\u3002\uFF1B;\\n]{0,30}?\\d+(?:\\.\\d+)?(?:%|\uFF05)?[^\u3002\uFF1B;\\n]{0,20}?(?:${REWRITE_VERBS})(?:[^\u3002\uFF1B;\uFF0C,\\n]{0,6}?\\d+(?:\\.\\d+)?(?:%|\uFF05)?)?`,
  "g"
);
var VERB_THEN_NUMBER = new RegExp(
  `(?:${THRESHOLD_WORDS})[^\u3002\uFF1B;\\n]{0,20}?(?:${REWRITE_VERBS})[^\u3002\uFF1B;\\n]{0,10}?\\d+(?:\\.\\d+)?(?:%|\uFF05)?`,
  "g"
);
function scanThresholdRewrites(text) {
  const ranges = [];
  for (const pattern of [NUMBER_THEN_VERB, VERB_THEN_NUMBER]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index === void 0) continue;
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== void 0 && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
      continue;
    }
    merged.push(range);
  }
  return merged;
}
var replaceRanges = (text, ranges) => {
  let result = "";
  let cursor = 0;
  for (const range of ranges) {
    result += text.slice(cursor, range.start) + THRESHOLD_REWRITE_PLACEHOLDER;
    cursor = range.end;
  }
  return result + text.slice(cursor);
};
function redactThresholdRewrites(text, options) {
  const ranges = scanThresholdRewrites(text);
  if (ranges.length === 0) return text;
  if (options.authorized) return text;
  options.onBlocked?.(ranges.length);
  return replaceRanges(text, ranges);
}

// src/credential/role-credential.ts
var RoleCredentialError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isJsonObject2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var requireText = (value, label) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", `${label} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  }
};
var requireInstant = (value, label) => {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", `${label} \u5FC5\u987B\u662F\u53EF\u89E3\u6790\u7684 UTC \u65F6\u95F4`);
  }
  return time;
};
var validateRequest = (input) => {
  if (input.version !== 1) throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", "version \u5FC5\u987B\u662F 1");
  requireText(input.issuer, "issuer");
  requireText(input.audience, "audience");
  requireText(input.subjectService, "subjectService");
  requireText(input.orgId, "orgId");
  requireText(input.region, "region");
  requireText(input.projectId, "projectId");
  requireText(input.grantRef, "grantRef");
  requireText(input.credentialId, "credentialId");
  requireText(input.initiator.id, "initiator.id");
  requireText(input.role.ref, "role.ref");
  requireText(input.runId, "runId");
  requireText(input.launchRef.launchId, "launchRef.launchId");
  if (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 1) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", "leaseEpoch \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570");
  }
  if (!Number.isSafeInteger(input.launchRef.fencingToken) || input.launchRef.fencingToken < 1) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", "launchRef.fencingToken \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570");
  }
  if (!Number.isSafeInteger(input.maxTtlMs) || input.maxTtlMs < 1) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", "maxTtlMs \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  for (const grant of input.initiator.grants) requireText(grant, "initiator.grants[]");
  for (const tool of input.role.toolSurface) requireText(tool, "role.toolSurface[]");
  for (const scope of input.role.dataVisibility) requireText(scope, "role.dataVisibility[]");
};
var validateWindow = (input) => {
  const issuedAt = requireInstant(input.issuedAt, "issuedAt");
  const expiresAt = requireInstant(input.expiresAt, "expiresAt");
  const runEndsAt = requireInstant(input.runEndsAt, "runEndsAt");
  if (expiresAt <= issuedAt) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_INVALID", "expiresAt \u5FC5\u987B\u665A\u4E8E issuedAt");
  }
  if (expiresAt > runEndsAt) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_TTL_EXCEEDS_RUN", "\u51ED\u636E\u65F6\u6548\u4E0D\u80FD\u8D85\u8FC7 Run \u751F\u547D\u5468\u671F\uFF08runEndsAt\uFF09");
  }
  if (expiresAt - issuedAt > input.maxTtlMs) {
    throw new RoleCredentialError("ROLE_CREDENTIAL_TTL_TOO_LONG", "\u51ED\u636E\u65F6\u6548\u8D85\u8FC7 maxTtlMs\uFF0C\u77ED\u671F\u51ED\u636E\u88AB\u62D2");
  }
};
var intersect = (grants, toolSurface) => {
  const surface = new Set(toolSurface);
  const picked = /* @__PURE__ */ new Set();
  const actions = [];
  for (const grant of grants) {
    if (surface.has(grant) && !picked.has(grant)) {
      picked.add(grant);
      actions.push(grant);
    }
  }
  return actions;
};
function deepFreeze3(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze3(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject2(value)) {
    for (const key of Object.keys(value)) deepFreeze3(value[key]);
    Object.freeze(value);
  }
}
function issueRoleCredential(input, sign) {
  validateRequest(input);
  validateWindow(input);
  const payload = {
    version: input.version,
    issuer: input.issuer,
    audience: input.audience,
    subjectService: input.subjectService,
    orgId: input.orgId,
    region: input.region,
    projectId: input.projectId,
    actions: intersect(input.initiator.grants, input.role.toolSurface),
    dataVisibility: [...input.role.dataVisibility],
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    grantRef: input.grantRef,
    credentialId: input.credentialId,
    initiatorId: input.initiator.id,
    runId: input.runId,
    roleRef: input.role.ref,
    leaseEpoch: input.leaseEpoch,
    launchRef: { ...input.launchRef }
  };
  deepFreeze3(payload);
  const credential = { ...payload, signature: sign(payload) };
  deepFreeze3(credential);
  return credential;
}

// src/credential/verify.ts
function verifyRoleCredential(credential, options) {
  if (!options.verifySignature(credential)) return { ok: false, code: "ROLE_CREDENTIAL_SIGNATURE_INVALID" };
  if (credential.audience !== options.expectedAudience) {
    return { ok: false, code: "ROLE_CREDENTIAL_AUDIENCE_MISMATCH" };
  }
  const now = Date.parse(options.now);
  const expiresAt = Date.parse(credential.expiresAt);
  if (Number.isNaN(now) || Number.isNaN(expiresAt) || now > expiresAt) {
    return { ok: false, code: "ROLE_CREDENTIAL_EXPIRED" };
  }
  if (credential.runId !== options.launch.runId) return { ok: false, code: "ROLE_CREDENTIAL_LAUNCH_MISMATCH" };
  if (credential.launchRef.launchId !== options.launch.launchId) {
    return { ok: false, code: "ROLE_CREDENTIAL_LAUNCH_MISMATCH" };
  }
  if (credential.launchRef.fencingToken !== options.launch.fencingToken) {
    return { ok: false, code: "ROLE_CREDENTIAL_LAUNCH_MISMATCH" };
  }
  if (credential.leaseEpoch < options.launch.leaseEpoch) return { ok: false, code: "ROLE_CREDENTIAL_EPOCH_STALE" };
  if (credential.leaseEpoch > options.launch.leaseEpoch) return { ok: false, code: "ROLE_CREDENTIAL_LAUNCH_MISMATCH" };
  return { ok: true };
}
function assertToolAllowed(credential, toolName) {
  if (!credential.actions.includes(toolName)) {
    throw new RoleCredentialError("TOOL_NOT_GRANTED", `\u5DE5\u5177 ${toolName} \u4E0D\u5728\u51ED\u636E actions \u5185\uFF0C\u6267\u884C\u88AB\u63A7\u5236\u9762\u62D2\u7EDD`);
  }
}
function assertDataVisible(credential, scope) {
  if (!credential.dataVisibility.includes(scope)) {
    throw new RoleCredentialError("DATA_SCOPE_NOT_VISIBLE", `\u6570\u636E\u9762 ${scope} \u4E0D\u5728\u51ED\u636E\u6570\u636E\u53EF\u89C1\u9762\u5185\uFF0C\u8BFB\u53D6\u88AB\u62D2`);
  }
}
function credentialOrigins(credential) {
  return { initiatorId: credential.initiatorId, roleRef: credential.roleRef };
}

// src/credential/launch-permit.ts
var LaunchPermitError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var permitKey = (runId, epoch) => `${runId}\0${epoch}`;
var requirePermitInput = (runId, epoch) => {
  if (typeof runId !== "string" || !runId.trim()) {
    throw new LaunchPermitError("LAUNCH_PERMIT_INVALID", "runId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new LaunchPermitError("LAUNCH_PERMIT_INVALID", "epoch \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570");
  }
};
function createLaunchPermitRegistry() {
  return { permits: /* @__PURE__ */ new Map() };
}
function grantLaunchPermit(registry, request) {
  requirePermitInput(request.runId, request.epoch);
  const key = permitKey(request.runId, request.epoch);
  if (registry.permits.has(key)) {
    throw new LaunchPermitError("LAUNCH_PERMIT_ALREADY_GRANTED", `\u542F\u52A8\u8BB8\u53EF\u5DF2\u767B\u8BB0: ${request.runId} epoch ${request.epoch}`);
  }
  const record = { runId: request.runId, epoch: request.epoch, state: "granted" };
  registry.permits.set(key, record);
  return record;
}
function consumeLaunchPermit(registry, request) {
  requirePermitInput(request.runId, request.epoch);
  for (const existing of registry.permits.values()) {
    if (existing.runId === request.runId && existing.epoch > request.epoch) {
      return { ok: false, code: "LAUNCH_PERMIT_EPOCH_STALE" };
    }
  }
  const key = permitKey(request.runId, request.epoch);
  const record = registry.permits.get(key);
  if (!record) return { ok: false, code: "LAUNCH_PERMIT_NOT_FOUND" };
  if (record.state === "revoked") return { ok: false, code: "LAUNCH_PERMIT_REVOKED" };
  if (record.state === "consumed") return { ok: false, code: "LAUNCH_PERMIT_ALREADY_CONSUMED" };
  const consumed = { ...record, state: "consumed" };
  registry.permits.set(key, consumed);
  return { ok: true, record: consumed };
}
function revokeLaunchPermit(registry, request) {
  requirePermitInput(request.runId, request.epoch);
  const key = permitKey(request.runId, request.epoch);
  const record = registry.permits.get(key);
  if (!record) {
    throw new LaunchPermitError("LAUNCH_PERMIT_NOT_FOUND", `\u542F\u52A8\u8BB8\u53EF\u672A\u767B\u8BB0: ${request.runId} epoch ${request.epoch}`);
  }
  const revoked = { ...record, state: "revoked" };
  registry.permits.set(key, revoked);
  return revoked;
}

// src/review/finding.ts
var ReviewFindingError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var REVIEW_FINDING_SEVERITIES = [
  "blocking",
  "major",
  "contributor-conflict",
  "deadlock",
  "business-ruling"
];
var REVIEW_EVIDENCE_KINDS = ["input", "candidate", "knowledge"];
var REVIEW_FINDING_STATUSES = [
  "defect",
  "unresolved",
  "counter-evidence",
  "not-covered"
];
var REVIEW_KINDS = ["deterministic", "model"];
var FINDING_KEYS = /* @__PURE__ */ new Set([
  "id",
  "severity",
  "location",
  "evidence",
  "suggestion",
  "reviewKind",
  "status",
  "premiseRefs"
]);
var LOCATION_KEYS = /* @__PURE__ */ new Set([
  "artifactId",
  "artifactRevision",
  "section",
  "lineStart",
  "lineEnd",
  "field"
]);
var EVIDENCE_KEYS = /* @__PURE__ */ new Set(["kind", "refId", "quote", "digest"]);
var invalid5 = (detail) => new ReviewFindingError("REVIEW_FINDING_INVALID", detail);
var isJsonObject3 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var assertClosedKeys5 = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid5(`${label} \u542B\u672A\u77E5\u952E ${key}`);
  }
};
var parseText3 = (value, label) => {
  if (typeof value !== "string" || !value.trim()) throw invalid5(`${label} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  return value;
};
var parsePositiveInt = (value, label) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw invalid5(`${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570`);
  }
  return value;
};
var DIGEST_PATTERN = /^[0-9a-f]{64}$/;
var parseDigest2 = (value, label) => {
  const digest = parseText3(value, label);
  if (!DIGEST_PATTERN.test(digest)) throw invalid5(`${label} \u5FC5\u987B\u662F 64 \u4F4D\u5341\u516D\u8FDB\u5236\u5185\u5BB9\u6458\u8981`);
  return digest;
};
var parseEnum = (value, allowed, label) => {
  if (typeof value !== "string") throw invalid5(`${label} \u5FC5\u987B\u662F ${allowed.join("/")}`);
  const match = allowed.find((item) => item === value);
  if (match === void 0) throw invalid5(`${label} \u5FC5\u987B\u662F ${allowed.join("/")}`);
  return match;
};
var parseLocation = (value) => {
  if (!isJsonObject3(value)) throw invalid5("location \u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys5(value, LOCATION_KEYS, "location");
  const lineStart = parsePositiveInt(value["lineStart"], "location.lineStart");
  const lineEnd = parsePositiveInt(value["lineEnd"], "location.lineEnd");
  if (lineEnd < lineStart) throw invalid5("location.lineEnd \u4E0D\u5F97\u5C0F\u4E8E location.lineStart");
  return {
    artifactId: parseText3(value["artifactId"], "location.artifactId"),
    artifactRevision: parsePositiveInt(value["artifactRevision"], "location.artifactRevision"),
    section: parseText3(value["section"], "location.section"),
    lineStart,
    lineEnd,
    field: parseText3(value["field"], "location.field")
  };
};
var parseEvidenceList = (value) => {
  if (!Array.isArray(value)) throw invalid5("evidence \u5FC5\u987B\u662F\u6570\u7EC4");
  if (value.length === 0) throw invalid5("evidence \u4E0D\u5F97\u4E3A\u7A7A\uFF1A\u6BCF\u6761\u53D1\u73B0\u81F3\u5C11\u4E00\u6761\u8BC1\u636E\u5F15\u7528");
  return value.map((item, index) => {
    const label = `evidence[${index}]`;
    if (!isJsonObject3(item)) throw invalid5(`${label} \u5FC5\u987B\u662F\u5BF9\u8C61`);
    assertClosedKeys5(item, EVIDENCE_KEYS, label);
    return {
      kind: parseEnum(item["kind"], REVIEW_EVIDENCE_KINDS, `${label}.kind`),
      refId: parseText3(item["refId"], `${label}.refId`),
      quote: parseText3(item["quote"], `${label}.quote`),
      digest: parseDigest2(item["digest"], `${label}.digest`)
    };
  });
};
var parsePremiseRefs = (value) => {
  if (!Array.isArray(value)) throw invalid5("premiseRefs \u5FC5\u987B\u662F\u6570\u7EC4");
  return value.map((item, index) => parseText3(item, `premiseRefs[${index}]`));
};
function deepFreeze4(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze4(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject3(value)) {
    for (const key of Object.keys(value)) deepFreeze4(value[key]);
    Object.freeze(value);
  }
}
function parseFinding(value) {
  if (!isJsonObject3(value)) throw invalid5("\u590D\u6838\u53D1\u73B0\u5FC5\u987B\u662F\u5BF9\u8C61");
  assertClosedKeys5(value, FINDING_KEYS, "\u590D\u6838\u53D1\u73B0");
  const finding = {
    id: parseText3(value["id"], "id"),
    severity: parseEnum(value["severity"], REVIEW_FINDING_SEVERITIES, "severity"),
    location: parseLocation(value["location"]),
    evidence: parseEvidenceList(value["evidence"]),
    suggestion: parseText3(value["suggestion"], "suggestion"),
    reviewKind: parseEnum(value["reviewKind"], REVIEW_KINDS, "reviewKind"),
    status: parseEnum(value["status"], REVIEW_FINDING_STATUSES, "status"),
    premiseRefs: parsePremiseRefs(value["premiseRefs"])
  };
  deepFreeze4(finding);
  return finding;
}

// src/review/finding-validate.ts
var isEvidenceLocated = (evidence, context) => {
  if (evidence.kind === "candidate") {
    return context.candidate.refId === evidence.refId && context.candidate.digest === evidence.digest;
  }
  return context.inputManifest.some(
    (entry) => entry.refId === evidence.refId && entry.digest === evidence.digest
  );
};
function validateFindings(findings, context) {
  const items = [];
  const downgraded = [];
  for (const finding of findings) {
    if (finding.location.artifactRevision !== context.candidate.revision) {
      throw new ReviewFindingError(
        "REVIEW_FINDING_REVISION_MISMATCH",
        `\u53D1\u73B0 ${finding.id} \u7ED1\u5B9A\u4FEE\u8BA2 ${finding.location.artifactRevision}\uFF0C\u5019\u9009\u4FEE\u8BA2\u4E3A ${context.candidate.revision}`
      );
    }
    const evidenceLocated = finding.evidence.every((evidence) => isEvidenceLocated(evidence, context));
    const status = evidenceLocated ? finding.status : "unresolved";
    if (!evidenceLocated) downgraded.push(finding.id);
    items.push({ findingId: finding.id, evidenceLocated, status });
  }
  return {
    candidateRevision: context.candidate.revision,
    items,
    downgradedToUnresolved: downgraded
  };
}

// src/review/visibility.ts
var PRODUCER_TRACE_KEY_PATTERNS = [
  "reasoning",
  "trace",
  "thought",
  "rationale",
  "scratchpad",
  "monologue"
];
var BASELINE_KEY_PATTERN = "baseline";
var isJsonObject4 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var matchesPattern = (key, patterns) => {
  const lowered = key.toLowerCase();
  return patterns.some((pattern) => lowered.includes(pattern));
};
var stripArrayItems = (items, patterns, path, removed) => items.map((item) => {
  if (isJsonObject4(item)) return stripKeys(item, patterns, path, removed);
  if (Array.isArray(item)) return stripArrayItems(item, patterns, path, removed);
  return item;
});
var stripKeys = (value, patterns, prefix, removed) => {
  const output = {};
  for (const [key, raw] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (matchesPattern(key, patterns)) {
      removed.push(path);
      continue;
    }
    if (isJsonObject4(raw)) output[key] = stripKeys(raw, patterns, path, removed);
    else if (Array.isArray(raw)) output[key] = stripArrayItems(raw, patterns, path, removed);
    else output[key] = raw;
  }
  return output;
};
var uniqueSorted = (values) => [...new Set(values)].sort();
function buildReviewerView(input) {
  const removed = [];
  const inputs = input.inputs.map((record, index) => stripKeys(record, PRODUCER_TRACE_KEY_PATTERNS, `inputs[${index}]`, removed));
  const candidate = stripKeys(input.candidate, PRODUCER_TRACE_KEY_PATTERNS, "candidate", removed);
  const baseline = input.baseline === void 0 ? void 0 : stripKeys(input.baseline, PRODUCER_TRACE_KEY_PATTERNS, "baseline", removed);
  return { inputs, candidate, baseline, removedKeys: uniqueSorted(removed) };
}
function buildProducerView(input) {
  const removed = [];
  const patterns = [...PRODUCER_TRACE_KEY_PATTERNS, BASELINE_KEY_PATTERN];
  const inputs = input.inputs.map((record, index) => stripKeys(record, patterns, `inputs[${index}]`, removed));
  const candidate = stripKeys(input.candidate, patterns, "candidate", removed);
  return { inputs, candidate, removedKeys: uniqueSorted(removed) };
}
function redactFindingsForProducer(findings) {
  const redacted = findings.map((finding) => ({
    id: finding.id,
    severity: finding.severity,
    location: finding.location,
    suggestion: finding.suggestion,
    reviewKind: finding.reviewKind,
    status: finding.status
  }));
  const removed = [];
  for (const finding of findings) {
    removed.push(`${finding.id}.evidence`, `${finding.id}.premiseRefs`);
  }
  return { findings: redacted, removedKeys: uniqueSorted(removed) };
}

// src/review/review-run.ts
import { randomUUID } from "node:crypto";
var ReviewRunError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var requireText2 = (value, label) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new ReviewRunError("REVIEW_RUN_INPUT_INVALID", `${label} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  }
  return value;
};
function planReviewRun(input) {
  const workId = requireText2(input.workId, "workId");
  const principalId = requireText2(input.reviewer.principalId, "reviewer.principalId");
  const roleId = requireText2(input.reviewer.roleId, "reviewer.roleId");
  const modelFamily = requireText2(input.reviewer.modelFamily, "reviewer.modelFamily");
  if (!Number.isSafeInteger(input.candidateRevision) || input.candidateRevision < 1) {
    throw new ReviewRunError("REVIEW_RUN_INPUT_INVALID", "candidateRevision \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 1 \u7684\u6574\u6570");
  }
  const producerConflict = input.producers.find((producer) => producer.principalId === principalId);
  if (producerConflict !== void 0) {
    throw new ReviewRunError(
      "REVIEWER_NOT_INDEPENDENT",
      `\u590D\u6838\u8005 ${principalId} \u662F\u672C\u4FEE\u8BA2\u7684\u751F\u4EA7\u8005\uFF08Run ${producerConflict.runId}\uFF09\uFF0C\u4E0D\u80FD\u517C\u4EFB\u590D\u6838`
    );
  }
  if (input.approvers.some((approver) => approver.principalId === principalId)) {
    throw new ReviewRunError("REVIEWER_NOT_INDEPENDENT", `\u590D\u6838\u8005 ${principalId} \u662F\u672C\u4FEE\u8BA2\u7684\u6279\u51C6\u8005\uFF0C\u4E0D\u80FD\u517C\u4EFB\u590D\u6838`);
  }
  const sameFamilyAsProducers = input.producers.some((producer) => producer.modelFamily === modelFamily);
  if (sameFamilyAsProducers && input.modelFamilyWaiver === void 0) {
    throw new ReviewRunError(
      "REVIEWER_MODEL_FAMILY_SAME",
      `\u590D\u6838\u8005\u4E0E\u751F\u4EA7\u8005\u540C\u6A21\u578B\u65CF ${modelFamily}\uFF0C\u9700\u8981\u663E\u5F0F waiver \u624D\u80FD\u653E\u884C`
    );
  }
  const runId = `review-${randomUUID()}`;
  if (input.producers.some((producer) => producer.runId === runId)) {
    throw new ReviewRunError("REVIEW_RUN_ID_COLLISION", `\u590D\u6838 Run \u53F7\u4E0E\u751F\u4EA7 Run \u51B2\u7A81: ${runId}`);
  }
  const sessionId = randomUUID();
  return {
    workId,
    runId,
    candidateRevision: input.candidateRevision,
    identity: { runId, sessionId, principalId, roleId },
    session: { rootSessionId: sessionId },
    roleBinding: { roleId, principalId, kind: "review", toolSurface: "read-only" },
    visibleInputs: {
      scope: "approved-input-manifest",
      candidate: true,
      baseline: input.baselineAvailable,
      producerReasoning: false
    },
    toolSurface: "read-only",
    route: { modelFamily, sameFamilyAsProducers },
    modelFamilyWaiver: input.modelFamilyWaiver
  };
}

// src/review/citation-check.ts
var CitationError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var assertCitation = (value, index) => {
  const label = `citations[${index}]`;
  if (typeof value !== "object" || value === null) throw new CitationError("CITATION_INVALID", `${label} \u5FC5\u987B\u662F\u5BF9\u8C61`);
  if (value.kind !== "input" && value.kind !== "knowledge") {
    throw new CitationError("CITATION_INVALID", `${label}.kind \u5FC5\u987B\u662F input/knowledge`);
  }
  if (typeof value.refId !== "string" || !value.refId.trim()) {
    throw new CitationError("CITATION_INVALID", `${label}.refId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  }
  if (typeof value.digest !== "string" || !value.digest.trim()) {
    throw new CitationError("CITATION_INVALID", `${label}.digest \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  }
};
var checkInputCitation = (citation, manifest) => {
  const entry = manifest.find((candidate) => candidate.refId === citation.refId);
  if (entry === void 0) {
    return [{
      code: "CITATION_INPUT_NOT_FOUND",
      refId: citation.refId,
      detail: `\u8F93\u5165\u6807\u8BC6\u7B26 ${citation.refId} \u4E0D\u5728\u8F93\u5165\u6E05\u5355\u5185`
    }];
  }
  if (entry.digest !== citation.digest) {
    return [{
      code: "CITATION_DIGEST_STALE",
      refId: citation.refId,
      detail: `\u8F93\u5165 ${citation.refId} \u7684\u5F15\u7528\u6458\u8981\u4E0E\u539F\u6587\u4E0D\u7B26`
    }];
  }
  return [];
};
var checkKnowledgeCitation = (citation, binding) => {
  const entry = binding.find((candidate) => candidate.refId === citation.refId);
  if (entry === void 0) {
    return [{
      code: "CITATION_KNOWLEDGE_NOT_FOUND",
      refId: citation.refId,
      detail: `\u77E5\u8BC6\u6807\u8BC6\u7B26 ${citation.refId} \u4E0D\u5728\u77E5\u8BC6\u7ED1\u5B9A\u5185`
    }];
  }
  const violations = [];
  if (!entry.inWorkBaseline || entry.status !== "available") {
    violations.push({
      code: "CITATION_NOT_IN_BINDING",
      refId: citation.refId,
      detail: `\u77E5\u8BC6 ${citation.refId} \u4E0D\u5728 Work \u57FA\u7EBF\u6216\u5F53\u524D\u4E0D\u53EF\u7528\uFF08status=${entry.status}\uFF09`
    });
  }
  if (citation.role === void 0 || !entry.visibleToRoles.includes(citation.role)) {
    violations.push({
      code: "CITATION_NOT_IN_BINDING",
      refId: citation.refId,
      detail: citation.role === void 0 ? `\u77E5\u8BC6 ${citation.refId} \u7684\u5F15\u7528\u672A\u58F0\u660E\u5F15\u7528\u65B9\u89D2\u8272\uFF0C\u65E0\u6CD5\u6838\u9A8C\u53EF\u89C1\u6027` : `\u89D2\u8272 ${citation.role} \u5BF9\u77E5\u8BC6 ${citation.refId} \u4E0D\u53EF\u89C1`
    });
  }
  if (citation.revision !== void 0 && citation.revision !== entry.revision) {
    violations.push({
      code: "CITATION_DIGEST_STALE",
      refId: citation.refId,
      detail: `\u77E5\u8BC6 ${citation.refId} \u5F15\u7528\u4FEE\u8BA2 ${String(citation.revision)}\uFF0C\u5F53\u524D\u4FEE\u8BA2 ${entry.revision}`
    });
  }
  if (citation.digest !== entry.digest) {
    violations.push({
      code: "CITATION_DIGEST_STALE",
      refId: citation.refId,
      detail: `\u77E5\u8BC6 ${citation.refId} \u7684\u5F15\u7528\u6458\u8981\u4E0E\u5168\u6587\u6458\u8981\u4E0D\u7B26`
    });
  }
  if (citation.claim !== void 0 && !entry.approvedClaims.includes(citation.claim)) {
    violations.push({
      code: "CITATION_NOT_IN_BINDING",
      refId: citation.refId,
      detail: `\u6BB5\u843D/claim ${citation.claim} \u4E0D\u5728 ${citation.refId} \u7684\u83B7\u51C6\u6E05\u5355\u5185`
    });
  }
  if (entry.kind === "method" && citation.use === "ruling") {
    violations.push({
      code: "CITATION_METHOD_AS_RULING",
      refId: citation.refId,
      detail: `\u65B9\u6CD5\u7C7B\u77E5\u8BC6 ${citation.refId} \u88AB\u5F15\u4E3A\u4E1A\u52A1\u88C1\u5B9A`
    });
  }
  return violations;
};
var checkPremises = (citation, manifest, binding) => {
  const violations = [];
  for (const premise of citation.premiseRefs ?? []) {
    const found = manifest.some((entry) => entry.refId === premise) || binding.some((entry) => entry.refId === premise);
    if (!found) {
      violations.push({
        code: "CITATION_PREMISE_MISSING",
        refId: citation.refId,
        detail: `\u5F15\u7528 ${citation.refId} \u58F0\u660E\u7684\u524D\u63D0 ${premise} \u65E2\u4E0D\u5728\u8F93\u5165\u6E05\u5355\u4E5F\u4E0D\u5728\u77E5\u8BC6\u7ED1\u5B9A\u5185`
      });
    }
  }
  return violations;
};
function checkCitations(input) {
  input.citations.forEach(assertCitation);
  const violations = [];
  for (const citation of input.citations) {
    if (citation.kind === "input") violations.push(...checkInputCitation(citation, input.inputManifest));
    else violations.push(...checkKnowledgeCitation(citation, input.knowledgeBinding));
    violations.push(...checkPremises(citation, input.inputManifest, input.knowledgeBinding));
  }
  return { status: violations.length === 0 ? "pass" : "reject", violations };
}
function citationVerdict(history) {
  const last = history[history.length - 1];
  const previous = history[history.length - 2];
  if (last === void 0) return "pass";
  if (last.status === "pass") return "pass";
  if (previous !== void 0 && previous.status === "reject") return "calibration-failed";
  return "reject";
}

// src/review/issue-ledger.ts
function effectiveMatchOf(observation) {
  return observation.effectiveMatch ?? observation.match;
}
var IssueLedgerError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var requireText3 = (value, label) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new IssueLedgerError("ISSUE_LEDGER_INPUT_INVALID", `${label} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  }
  return value;
};
function deepFreeze5(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze5(item);
    Object.freeze(value);
    return value;
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze5(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}
var buildLedger = (issues, observations) => deepFreeze5({ issues: [...issues], observations: [...observations] });
var normalizeTitle = (title) => title.trim().replace(/\s+/g, " ");
var titleOf = (finding) => finding.summary ?? finding.key;
var businessKeyOf = (finding, policy) => {
  const declared = policy[finding.kind];
  if (declared === void 0 || declared.length === 0) return void 0;
  const parts = [];
  for (const field of declared) {
    const value = finding.fields?.[field];
    if (value === void 0 || typeof value === "string" && !value.trim()) return void 0;
    parts.push(`${field}=${String(value)}`);
  }
  return `${finding.kind}|${parts.join("|")}`;
};
var findOpenIssue = (issues, appId, kind, businessKey, normalizedTitle) => issues.find((issue) => {
  if (issue.appId !== appId || issue.kind !== kind || issue.state !== "OPEN") return false;
  return businessKey !== void 0 ? issue.businessKey === businessKey : issue.businessKey === void 0 && normalizeTitle(issue.title) === normalizedTitle;
});
var lastObservationOf = (observations, issueId) => {
  let latest;
  for (const observation of observations) {
    if (observation.issueId === issueId) latest = observation;
  }
  return latest;
};
var patchIssue = (issues, issueId, patch) => issues.map((issue) => issue.issueId === issueId ? deepFreeze5(patch(issue)) : issue);
var patchObservation = (observations, observationId, patch) => observations.map((observation) => observation.observationId === observationId ? deepFreeze5(patch(observation)) : observation);
function emptyIssueLedger() {
  return buildLedger([], []);
}
function recordBatch(ledger, input) {
  const appId = requireText3(input.appId, "appId");
  const batchId = requireText3(input.batchId, "batchId");
  const runId = requireText3(input.runId, "runId");
  const observedAt = requireText3(input.observedAt, "observedAt");
  const incoming = input.findings.map((finding, index) => ({ finding, observationId: `${batchId}#${runId}#${index + 1}` }));
  const duplicate = incoming.some(
    (entry) => ledger.observations.some((observation) => observation.observationId === entry.observationId)
  );
  if (duplicate) {
    return deepFreeze5({ ledger, created: [], linkedCertain: [], linkedUncertain: [], duplicate: true });
  }
  let issues = ledger.issues;
  let observations = ledger.observations;
  const created = [];
  const linkedCertain = [];
  const linkedUncertain = [];
  for (const entry of incoming) {
    const businessKey = businessKeyOf(entry.finding, input.businessKeyPolicy);
    const title = titleOf(entry.finding);
    const existing = findOpenIssue(issues, appId, entry.finding.kind, businessKey, normalizeTitle(title));
    const match = existing === void 0 ? "NEW" : businessKey !== void 0 ? "CERTAIN" : "UNCERTAIN";
    const status = match === "UNCERTAIN" ? "PENDING_REVIEW" : "CONFIRMED";
    let issueId;
    if (existing === void 0) {
      issueId = `issue-${entry.observationId}`;
      issues = [...issues, deepFreeze5({
        issueId,
        appId,
        kind: entry.finding.kind,
        businessKey,
        title,
        state: "OPEN",
        openedAt: observedAt,
        openedByObservationId: entry.observationId,
        unobservedBatchCount: 0
      })];
      created.push(issueId);
    } else {
      issueId = existing.issueId;
      if (match === "CERTAIN") linkedCertain.push(issueId);
      else linkedUncertain.push(issueId);
    }
    issues = patchIssue(issues, issueId, (issue) => ({
      ...issue,
      lastObservedAt: observedAt,
      lastObservedBatchId: batchId
    }));
    observations = [...observations, deepFreeze5({
      observationId: entry.observationId,
      issueId,
      batchId,
      runId,
      observedAt,
      finding: entry.finding,
      match,
      status
    })];
  }
  return deepFreeze5({ ledger: buildLedger(issues, observations), created, linkedCertain, linkedUncertain, duplicate: false });
}
function closeBatchNotObserved(ledger, input) {
  const appId = requireText3(input.appId, "appId");
  const batchId = requireText3(input.batchId, "batchId");
  const observed = new Set(input.observedIssueIds);
  const issues = ledger.issues.map(
    (issue) => issue.appId === appId && issue.state === "OPEN" && !observed.has(issue.issueId) ? deepFreeze5({ ...issue, unobservedBatchCount: issue.unobservedBatchCount + 1, lastUnobservedBatchId: batchId }) : issue
  );
  return buildLedger(issues, ledger.observations);
}
var appendDecision = (issue, decision) => [
  ...issue.decisions ?? [],
  decision
];
function reevaluate(ledger, input) {
  const observationId = requireText3(input.observationId, "observationId");
  const by = requireText3(input.by, "by");
  const at = requireText3(input.at, "at");
  const observation = ledger.observations.find((candidate) => candidate.observationId === observationId);
  if (observation === void 0) {
    throw new IssueLedgerError("ISSUE_NOT_FOUND", `\u89C2\u5BDF\u4E0D\u5B58\u5728: ${observationId}`);
  }
  if (observation.status !== "PENDING_REVIEW") {
    throw new IssueLedgerError("ISSUE_REEVALUATE_NOT_PENDING", `\u89C2\u5BDF ${observationId} \u4E0D\u662F\u5F85\u91CD\u8BC4\u72B6\u6001`);
  }
  const decision = { observationId, decision: input.decision, by, at };
  if (input.decision === "CONFIRM_LINK") {
    const observations2 = patchObservation(ledger.observations, observationId, (candidate) => ({
      ...candidate,
      status: "CONFIRMED",
      effectiveMatch: "CERTAIN",
      reevaluatedBy: by,
      reevaluatedAt: at
    }));
    const issues2 = patchIssue(ledger.issues, observation.issueId, (issue) => ({
      ...issue,
      lastObservedAt: observation.observedAt,
      lastObservedBatchId: observation.batchId,
      decisions: appendDecision(issue, decision)
    }));
    return buildLedger(issues2, observations2);
  }
  const origin = ledger.issues.find((issue) => issue.issueId === observation.issueId);
  if (origin === void 0) {
    throw new IssueLedgerError("ISSUE_NOT_FOUND", `\u89C2\u5BDF\u6307\u5411\u7684\u95EE\u9898\u4E0D\u5B58\u5728: ${observation.issueId}`);
  }
  const newIssueId = `issue-${observationId}`;
  const newIssue = deepFreeze5({
    issueId: newIssueId,
    appId: origin.appId,
    kind: observation.finding.kind,
    title: titleOf(observation.finding),
    state: "OPEN",
    openedAt: observation.observedAt,
    openedByObservationId: observationId,
    lastObservedAt: observation.observedAt,
    lastObservedBatchId: observation.batchId,
    unobservedBatchCount: 0,
    splitFrom: origin.issueId,
    splitAt: at,
    decisions: [decision]
  });
  const observations = patchObservation(ledger.observations, observationId, (candidate) => ({
    ...candidate,
    issueId: newIssueId,
    status: "CONFIRMED",
    effectiveMatch: "NEW",
    reevaluatedBy: by,
    reevaluatedAt: at
  }));
  const issues = patchIssue(ledger.issues, origin.issueId, (issue) => {
    const latest = lastObservationOf(observations, issue.issueId);
    return {
      ...issue,
      lastObservedAt: latest?.observedAt,
      lastObservedBatchId: latest?.batchId,
      decisions: appendDecision(issue, decision)
    };
  });
  return buildLedger([...issues, newIssue], observations);
}
function closeIssue(ledger, input) {
  const issueId = requireText3(input.issueId, "issueId");
  requireText3(input.by, "by");
  requireText3(input.at, "at");
  requireText3(input.reason, "reason");
  const issue = ledger.issues.find((candidate) => candidate.issueId === issueId);
  if (issue === void 0) {
    throw new IssueLedgerError("ISSUE_NOT_FOUND", `\u95EE\u9898\u4E0D\u5B58\u5728: ${issueId}`);
  }
  if (issue.state === "CLOSED") {
    throw new IssueLedgerError("ISSUE_ALREADY_CLOSED", `\u95EE\u9898 ${issueId} \u5DF2\u5173\u95ED`);
  }
  const issues = patchIssue(ledger.issues, issueId, (candidate) => ({
    ...candidate,
    state: "CLOSED",
    closedAt: input.at,
    closedBy: input.by,
    closeReason: input.reason
  }));
  return buildLedger(issues, ledger.observations);
}
function observationsOfIssue(ledger, issueId) {
  return deepFreeze5(ledger.observations.filter((observation) => observation.issueId === issueId));
}

// src/execution-limits/scenario-budget.ts
var ScenarioBudgetError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var DEFAULT_COST_MULTIPLIER_CAP = Object.freeze({ tokens: 5, durationMillis: 3 });
var isRecord2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var requireNonNegativeInt = (value, label) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ScenarioBudgetError("SCENARIO_BUDGET_INVALID", `${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 0 \u7684\u6574\u6570`);
  }
  return value;
};
var requireObject = (value, label) => {
  if (!isRecord2(value)) throw new ScenarioBudgetError("SCENARIO_BUDGET_INVALID", `${label} \u5FC5\u987B\u662F\u5BF9\u8C61`);
  return value;
};
function parseScenarioBudget(input) {
  const record = requireObject(input, "\u573A\u666F\u9884\u7B97");
  const maxCost = requireObject(record["maxCost"], "maxCost");
  const costMultiplierCap = requireObject(record["costMultiplierCap"], "costMultiplierCap");
  const budget = {
    maxDepth: requireNonNegativeInt(record["maxDepth"], "maxDepth"),
    maxRetries: requireNonNegativeInt(record["maxRetries"], "maxRetries"),
    maxConcurrency: requireNonNegativeInt(record["maxConcurrency"], "maxConcurrency"),
    maxCost: {
      tokens: requireNonNegativeInt(maxCost["tokens"], "maxCost.tokens"),
      milliseconds: requireNonNegativeInt(maxCost["milliseconds"], "maxCost.milliseconds")
    },
    costMultiplierCap: {
      tokens: requireNonNegativeInt(costMultiplierCap["tokens"], "costMultiplierCap.tokens"),
      durationMillis: requireNonNegativeInt(costMultiplierCap["durationMillis"], "costMultiplierCap.durationMillis")
    }
  };
  return Object.freeze({
    ...budget,
    maxCost: Object.freeze({ ...budget.maxCost }),
    costMultiplierCap: Object.freeze({ ...budget.costMultiplierCap })
  });
}
function capPlanBudget(planBudget, scenarioBudget) {
  const checks = [
    { field: "maxSteps", plan: planBudget.maxSteps, cap: scenarioBudget.maxDepth },
    { field: "maxRetries", plan: planBudget.maxRetries, cap: scenarioBudget.maxRetries },
    { field: "maxConcurrency", plan: planBudget.maxConcurrency, cap: scenarioBudget.maxConcurrency },
    { field: "maxTokens", plan: planBudget.maxTokens, cap: scenarioBudget.maxCost.tokens },
    { field: "maxDurationMs", plan: planBudget.maxDurationMs, cap: scenarioBudget.maxCost.milliseconds }
  ];
  return checks.filter((check) => check.plan > check.cap).map((check) => Object.freeze({ field: check.field, plan: check.plan, cap: check.cap }));
}

// src/execution-limits/budget-ledger.ts
var BudgetLedgerError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isRecord3 = (value) => typeof value === "object" && value !== null;
var requireNonNegativeInt2 = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BudgetLedgerError("BUDGET_AMOUNT_INVALID", `${label} \u5FC5\u987B\u662F\u4E0D\u5C0F\u4E8E 0 \u7684\u6574\u6570`);
  }
  return value;
};
var requireAmount = (amount, label) => ({
  tokens: requireNonNegativeInt2(amount.tokens, `${label}.tokens`),
  milliseconds: requireNonNegativeInt2(amount.milliseconds, `${label}.milliseconds`)
});
var freezeAmount = (amount) => Object.freeze({ ...amount });
var freezeState = (state) => {
  Object.freeze(state.caps);
  Object.freeze(state.reserved);
  Object.freeze(state.committed);
  for (const reservation of state.reservations) Object.freeze(reservation);
  Object.freeze(state.reservations);
  for (const record of state.extensions) Object.freeze(record);
  Object.freeze(state.extensions);
  return Object.freeze(state);
};
var addAmount = (left, right) => ({
  tokens: left.tokens + right.tokens,
  milliseconds: left.milliseconds + right.milliseconds
});
var subtractAmount = (left, right) => ({
  tokens: left.tokens - right.tokens,
  milliseconds: left.milliseconds - right.milliseconds
});
function createBudgetLedger(scenarioId, caps) {
  const checked = requireAmount(caps, "caps");
  return freezeState({
    scenarioId,
    caps: freezeAmount(checked),
    reserved: freezeAmount({ tokens: 0, milliseconds: 0 }),
    committed: freezeAmount({ tokens: 0, milliseconds: 0 }),
    reservations: [],
    extensions: []
  });
}
var findReservation = (state, reservationId) => state.reservations.find((reservation) => reservation.id === reservationId);
var settle = (state, reservationId, status) => {
  const reservation = findReservation(state, reservationId);
  if (!reservation) throw new BudgetLedgerError("RESERVATION_NOT_FOUND", `\u9884\u7559 ${reservationId} \u4E0D\u5B58\u5728`);
  if (reservation.status !== "reserved") {
    throw new BudgetLedgerError("RESERVATION_ALREADY_SETTLED", `\u9884\u7559 ${reservationId} \u5DF2\u7ED3\u7B97`);
  }
  const next = state.reservations.map((item) => item.id === reservationId ? { ...item, status } : item);
  const reserved = subtractAmount(state.reserved, reservation.amount);
  const committed = status === "committed" ? addAmount(state.committed, reservation.amount) : state.committed;
  return freezeState({ ...state, reserved: freezeAmount(reserved), committed: freezeAmount(committed), reservations: next });
};
function reserve(state, scope, amount) {
  const checked = requireAmount(amount, "amount");
  const live = state.reservations.find((reservation2) => reservation2.status === "reserved" && reservation2.scope === scope);
  if (live) throw new BudgetLedgerError("BUDGET_SCOPE_ALREADY_RESERVED", `scope ${scope} \u5DF2\u6709\u672A\u7ED3\u7B97\u9884\u7559`);
  const occupied = addAmount(state.committed, state.reserved);
  if (occupied.tokens + checked.tokens > state.caps.tokens || occupied.milliseconds + checked.milliseconds > state.caps.milliseconds) {
    throw new BudgetLedgerError(
      "BUDGET_EXHAUSTED",
      `\u9884\u7B97\u4F59\u989D\u4E0D\u8DB3\uFF1A\u5DF2\u5360\u7528 token ${occupied.tokens}/\u8017\u65F6 ${occupied.milliseconds}ms\uFF0C\u4E0A\u9650 token ${state.caps.tokens}/\u8017\u65F6 ${state.caps.milliseconds}ms`
    );
  }
  const reservation = Object.freeze({
    id: `res-${state.reservations.length + 1}`,
    scope,
    amount: freezeAmount(checked),
    status: "reserved"
  });
  const next = {
    ...state,
    reserved: freezeAmount(addAmount(state.reserved, checked)),
    reservations: [...state.reservations, reservation]
  };
  return { state: freezeState(next), reservation };
}
var commit = (state, reservationId) => settle(state, reservationId, "committed");
var release = (state, reservationId) => settle(state, reservationId, "released");
function extendBudget(state, request, audit) {
  if (!isRecord3(audit)) throw new BudgetLedgerError("BUDGET_EXTENSION_UNAUDITED", "\u6269\u9650\u7F3A\u5C11\u5BA1\u8BA1\u8BB0\u5F55");
  const auditRef = audit["auditRef"];
  const approvedBy = audit["approvedBy"];
  if (typeof auditRef !== "string" || auditRef.length === 0 || typeof approvedBy !== "string" || approvedBy.length === 0) {
    throw new BudgetLedgerError("BUDGET_EXTENSION_UNAUDITED", "\u6269\u9650\u5BA1\u8BA1\u8BB0\u5F55\u7F3A\u5C11 auditRef \u6216 approvedBy");
  }
  const additionalTokens = requireNonNegativeInt2(request.additionalTokens, "additionalTokens");
  const additionalMilliseconds = requireNonNegativeInt2(request.additionalMilliseconds, "additionalMilliseconds");
  const record = Object.freeze({
    auditRef,
    approvedBy,
    additionalTokens,
    additionalMilliseconds
  });
  return freezeState({
    ...state,
    caps: freezeAmount({ tokens: state.caps.tokens + additionalTokens, milliseconds: state.caps.milliseconds + additionalMilliseconds }),
    extensions: [...state.extensions, record]
  });
}

// src/execution-limits/degrade-order.ts
var DegradeOrderError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var STOPPABLE_STATES = /* @__PURE__ */ new Set(["PENDING", "RUNNING", "UNKNOWN"]);
var SELF_REPAIR_MIN_ATTEMPTS = 2;
function planDegradation(formation, exhausted, roles) {
  const consultRoleIds = roles?.consultRoleIds ?? [];
  const extraProtected = roles?.protectedStepIds ?? [];
  const review = formation.steps.find((step) => step.kind === "review");
  const protectedIds = /* @__PURE__ */ new Set([
    ...extraProtected,
    ...review ? [review.stepId] : []
  ]);
  const stoppable = exhausted ? formation.steps.filter((step) => STOPPABLE_STATES.has(step.state)) : [];
  const taken = /* @__PURE__ */ new Set();
  const tiers = [
    {
      tier: "consult",
      steps: stoppable.filter((step) => !taken.has(step.stepId) && consultRoleIds.includes(step.roleId))
    },
    {
      tier: "self-repair",
      steps: stoppable.filter((step) => !taken.has(step.stepId) && step.attempts >= SELF_REPAIR_MIN_ATTEMPTS)
    },
    {
      tier: "contribution",
      steps: stoppable.filter((step) => !taken.has(step.stepId) && formation.degradable[step.stepId] !== void 0)
    }
  ];
  const stopOrder = [];
  for (const { tier, steps } of tiers) {
    for (const step of steps) {
      if (taken.has(step.stepId)) continue;
      taken.add(step.stepId);
      if (protectedIds.has(step.stepId)) {
        throw new DegradeOrderError("DEGRADE_PROTECTED", `\u6B65\u9AA4 ${step.stepId} \u5C5E\u4E0D\u53EF\u964D\u7EA7\u96C6\u5408\uFF08\u786E\u5B9A\u6027\u6821\u9A8C\u3001\u6765\u6E90\u6E05\u5355\u3001\u72EC\u7ACB\u590D\u6838\uFF09\uFF0C\u4E0D\u5F97\u8FDB\u5165\u505C\u6B62\u6E05\u5355`);
      }
      stopOrder.push(buildStop(step, tier, formation));
    }
  }
  const notDone = stopOrder.map((stop) => ({
    stepId: stop.stepId,
    roleId: stop.roleId,
    note: stop.note
  }));
  const reviewDone = review !== void 0 && review.state === "DONE";
  if (review && !reviewDone) {
    notDone.push({
      stepId: review.stepId,
      roleId: review.roleId,
      note: "\u72EC\u7ACB\u590D\u6838\u672A\u8DD1\uFF0C\u4E0D\u653E\u884C"
    });
  }
  return {
    stopOrder: stopOrder.map((stop) => Object.freeze({ ...stop })),
    notDone: notDone.map((item) => Object.freeze({ ...item })),
    releaseAllowed: review === void 0 || reviewDone
  };
}
var buildStop = (step, tier, formation) => {
  if (tier === "contribution") {
    const substitute = formation.degradable[step.stepId];
    return {
      stepId: step.stepId,
      roleId: step.roleId,
      tier,
      substitute,
      note: `\u9884\u7B97\u8017\u5C3D\uFF0C\u505C\u6B62\u53EF\u964D\u7EA7\u4F9B\u7A3F\u5C97\u4F4D\uFF1B\u7F3A${step.roleId}\u4F9B\u7A3F\uFF08\u8865\u4F4D\uFF1A${substitute}\uFF09`
    };
  }
  if (tier === "self-repair") {
    return { stepId: step.stepId, roleId: step.roleId, tier, note: "\u9884\u7B97\u8017\u5C3D\uFF0C\u505C\u6B62\u7B2C\u4E8C\u8F6E\u81EA\u4FEE" };
  }
  return { stepId: step.stepId, roleId: step.roleId, tier, note: "\u9884\u7B97\u8017\u5C3D\uFF0C\u505C\u6B62\u4F1A\u8BCA\u89D2\u8272\u6B65\u9AA4" };
};

// src/execution-limits/cost-report.ts
var sumAxis = (values) => {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return total;
};
function buildCostReport(scenarioId, lines) {
  return {
    scenarioId,
    lines: lines.map((line) => Object.freeze({ ...line, usage: Object.freeze({ ...line.usage }) })),
    total: {
      tokens: sumAxis(lines.map((line) => line.usage.tokens)),
      milliseconds: sumAxis(lines.map((line) => line.usage.milliseconds))
    }
  };
}
function costMultiplier(report, mainPath) {
  const ratio2 = (total, base) => total === null || base === null || base <= 0 ? null : total / base;
  return {
    tokens: ratio2(report.total.tokens, mainPath.tokens),
    milliseconds: ratio2(report.total.milliseconds, mainPath.milliseconds)
  };
}
function checkCostMultiplier(report, mainPath, caps) {
  const multiplier = costMultiplier(report, mainPath);
  const breaches = [];
  if (multiplier.tokens !== null && multiplier.tokens > caps.tokens) {
    breaches.push({ metric: "tokens", multiplier: multiplier.tokens, cap: caps.tokens });
  }
  if (multiplier.milliseconds !== null && multiplier.milliseconds > caps.durationMillis) {
    breaches.push({ metric: "milliseconds", multiplier: multiplier.milliseconds, cap: caps.durationMillis });
  }
  if (breaches.length === 0) return { exceeded: false, stopDispatch: false, alert: null };
  return {
    exceeded: true,
    stopDispatch: true,
    alert: { code: "COST_MULTIPLIER_EXCEEDED", breaches }
  };
}

// src/repair/dispute-levels.ts
var DISPUTE_LEVELS = [
  "blocking",
  "major",
  "contributor-conflict",
  "deadlock",
  "business-ruling"
];
var DISPUTE_ROUND_LIMITS = {
  blocking: 2,
  major: 2,
  "contributor-conflict": 1,
  deadlock: 1,
  "business-ruling": null
};
var DisputeError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
function classifyDispute(finding) {
  switch (finding.severity) {
    case "blocking":
    case "major":
    case "contributor-conflict":
    case "deadlock":
    case "business-ruling":
      return finding.severity;
    default:
      throw new DisputeError(
        "DISPUTE_LEVEL_UNKNOWN",
        `\u53D1\u73B0 ${finding.id} \u7684\u7EA7\u522B ${finding.severity} \u4E0D\u5C5E\u4E8E\u4E94\u7EA7\u5206\u6B67`
      );
  }
}
function nextDisputeAction(level, roundsSoFar, sameFindingRecurring = false) {
  if (!Number.isInteger(roundsSoFar) || roundsSoFar < 0) {
    throw new DisputeError("DISPUTE_ROUNDS_INVALID", `\u8F6E\u6B21 ${roundsSoFar} \u975E\u6CD5\uFF0C\u987B\u4E3A\u975E\u8D1F\u6574\u6570`);
  }
  const escalateToDeadlock = sameFindingRecurring && level !== "deadlock" && level !== "business-ruling";
  const effective = escalateToDeadlock ? "deadlock" : level;
  const rounds = escalateToDeadlock ? 0 : roundsSoFar;
  switch (effective) {
    case "blocking": {
      if (rounds < DISPUTE_ROUND_LIMITS.blocking) {
        return { level, action: "new-self-repair-run", actor: "producer", autonomyLevel: "A0", newRun: true, fallback: null };
      }
      return {
        level,
        action: "mark-qc-not-passed",
        actor: "producer",
        autonomyLevel: "A0",
        newRun: false,
        fallback: { disposition: "qc-not-passed-no-delivery", deliverable: false, autonomyLevel: "A0" }
      };
    }
    case "major": {
      if (rounds < DISPUTE_ROUND_LIMITS.major) {
        return { level, action: "owner-adjudication", actor: "data-management-owner", autonomyLevel: "A0", newRun: false, fallback: null };
      }
      return {
        level,
        action: "conservative-baseline",
        actor: "data-management-owner",
        autonomyLevel: "A0",
        newRun: false,
        fallback: { disposition: "conservative-wording-marked", deliverable: true, autonomyLevel: "A0" }
      };
    }
    case "contributor-conflict": {
      if (rounds < DISPUTE_ROUND_LIMITS["contributor-conflict"]) {
        return { level, action: "owner-adjudication", actor: "data-management-owner", autonomyLevel: "A0", newRun: false, fallback: null };
      }
      return {
        level,
        action: "escalate-human-package",
        actor: "data-management-owner",
        autonomyLevel: "A1",
        newRun: false,
        fallback: { disposition: "both-opinions-into-package", deliverable: false, autonomyLevel: "A1" }
      };
    }
    case "deadlock": {
      if (rounds < DISPUTE_ROUND_LIMITS.deadlock) {
        return { level, action: "arbitration-run", actor: "arbitration-run", autonomyLevel: "A0", newRun: true, fallback: null };
      }
      return {
        level,
        action: "escalate-human-package",
        actor: "incumbent-role-holder",
        autonomyLevel: "A1",
        newRun: false,
        fallback: { disposition: "human-package-with-evidence", deliverable: false, autonomyLevel: "A1" }
      };
    }
    case "business-ruling":
      return { level, action: "human-ruling", actor: "incumbent-role-holder", autonomyLevel: "A1", newRun: false, fallback: null };
  }
}
function arbitrationScope(findings, targetId) {
  const target = findings.find((finding) => finding.id === targetId);
  if (target === void 0) {
    throw new DisputeError("ARBITRATION_TARGET_NOT_FOUND", `\u4EF2\u88C1\u76EE\u6807\u53D1\u73B0 ${targetId} \u4E0D\u5728\u53D1\u73B0\u6E05\u5355\u4E2D`);
  }
  return target;
}

// src/repair/targeted-repair.ts
var MAX_REPAIR_ROUNDS = 2;
var RepairError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
function buildRepairRequest(findings, candidate, repairedRunId) {
  if (findings.length === 0) {
    throw new RepairError("REPAIR_NO_FINDINGS", "\u8FD4\u4FEE\u8BF7\u6C42\u5FC5\u987B\u643A\u5E26\u81F3\u5C11\u4E00\u6761\u53D1\u73B0");
  }
  const ordered = [...findings].sort(
    (left, right) => left.location.startLine - right.location.startLine || left.location.endLine - right.location.endLine
  );
  const items = [];
  for (const finding of ordered) {
    const { startLine, endLine } = finding.location;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > candidate.lines.length) {
      throw new RepairError(
        "REPAIR_LOCATION_INVALID",
        `\u53D1\u73B0 ${finding.id} \u7684\u884C\u533A\u95F4 ${startLine}-${endLine} \u8D8A\u754C\u6216\u975E\u6CD5\uFF08\u5019\u9009\u5171 ${candidate.lines.length} \u884C\uFF09`
      );
    }
    const last = items.length > 0 ? items[items.length - 1] : void 0;
    if (last !== void 0 && startLine <= last.endLine) {
      items[items.length - 1] = {
        findingIds: [...last.findingIds, finding.id],
        startLine: last.startLine,
        endLine: Math.max(last.endLine, endLine)
      };
    } else {
      items.push({ findingIds: [finding.id], startLine, endLine });
    }
  }
  const runId = `repair-${repairedRunId}`;
  if (runId === repairedRunId) {
    throw new RepairError("REPAIR_RUN_ID_COLLISION", `\u65B0 Run \u7F16\u53F7 ${runId} \u4E0E\u88AB\u4FEE Run \u76F8\u540C`);
  }
  return {
    runId,
    repairedRunId,
    baseCandidateId: candidate.candidateId,
    baseRevision: candidate.revision,
    items
  };
}
function verifyUnaffected(before, after, findings) {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const affected = /* @__PURE__ */ new Set();
  for (const finding of findings) {
    for (let line = finding.location.startLine; line <= finding.location.endLine; line += 1) {
      affected.add(line);
    }
  }
  const longest = Math.max(beforeLines.length, afterLines.length);
  for (let index = 0; index < longest; index += 1) {
    const lineNumber = index + 1;
    if (affected.has(lineNumber)) continue;
    const oldLine = index < beforeLines.length ? beforeLines[index] : "";
    const newLine = index < afterLines.length ? afterLines[index] : "";
    if (oldLine !== newLine) {
      throw new RepairError("REPAIR_SCOPE_VIOLATION", `\u7B2C ${lineNumber} \u884C\u4E0D\u5728\u8FD4\u4FEE\u8303\u56F4\u5185\u4F46\u5185\u5BB9\u53D1\u751F\u53D8\u5316`);
    }
  }
}
function createChangeNote(newRevision, note) {
  if (newRevision.length === 0) {
    throw new RepairError("REPAIR_REVISION_EMPTY", "\u4FEE\u6539\u8BF4\u660E\u5FC5\u987B\u7ED1\u5B9A\u975E\u7A7A\u4FEE\u8BA2\u53F7");
  }
  if (note.trim().length === 0) {
    throw new RepairError("REPAIR_NOTE_EMPTY", "\u4FEE\u6539\u8BF4\u660E\u4E0D\u5F97\u4E3A\u7A7A");
  }
  return { revision: newRevision, note };
}
function repairVerdict(rounds) {
  if (!Number.isInteger(rounds) || rounds < 0) {
    throw new RepairError("REPAIR_ROUNDS_INVALID", `\u8FD4\u4FEE\u8F6E\u6B21 ${rounds} \u975E\u6CD5\uFF0C\u987B\u4E3A\u975E\u8D1F\u6574\u6570`);
  }
  const withinRoundLimit = rounds < MAX_REPAIR_ROUNDS;
  return { withinRoundLimit, outcome: withinRoundLimit ? "repair-again" : "escalate-or-keep-failed" };
}

// src/delivery/release-tier.ts
function independenceAccepted(method) {
  return method === "deterministic" || method === "human-review";
}
function decideReleaseTier(input) {
  const hold = (basis) => ({ tier: "A1", autoReleasable: false, basis });
  if (!independenceAccepted(input.independence)) return hold(["INDEPENDENT_QC_MISSING"]);
  if (input.regulated) {
    const basis = ["REGULATED_ALWAYS_A1"];
    if (!input.signingRulesKnown) basis.push("SIGNING_RULES_UNKNOWN_HOLD_A1");
    return hold(basis);
  }
  if (input.environment === "development" && input.dataClass === "synthetic") {
    return { tier: "A2", autoReleasable: true, basis: ["DEVELOPMENT_SYNTHETIC_A2"] };
  }
  if (input.environment === "production" && input.dataClass === "real") {
    const capAllowsA2 = input.tenantCap === "A2" || input.tenantCap === "A3";
    if (input.trackRecordMet && capAllowsA2) {
      return { tier: "A2", autoReleasable: true, basis: ["TRACK_RECORD_MET_TENANT_CAP_ALLOWS"] };
    }
    return hold(["REAL_PROJECT_DEFAULT_A1"]);
  }
  return hold(["ENVIRONMENT_DATA_MISMATCH_A1"]);
}
function buildReleaseReceipt(verdict, input, meta, binding) {
  return {
    tier: verdict.tier,
    autoReleasable: verdict.autoReleasable,
    basis: [...verdict.basis],
    environment: input.environment,
    dataClass: input.dataClass,
    regulated: input.regulated,
    trackRecordMet: input.trackRecordMet,
    tenantCap: input.tenantCap,
    independence: input.independence,
    decidedAt: meta.decidedAt,
    actor: meta.actor,
    ...binding !== void 0 ? { artifactRevision: binding.artifactRevision, testSetDigest: binding.testSetDigest } : {}
  };
}

// src/delivery/versioned-delivery.ts
var DELIVERY_TERMINAL_STATES = ["WITHDRAWN", "SUPERSEDED"];
var DeliveryError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isAbsolutePath = (path) => path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path);
var hasParentSegment = (path) => path.split(/[\\/]/).some((segment) => segment === "..");
var isHex = (value) => /^[0-9a-fA-F]+$/.test(value);
var fail = (code, detail) => {
  throw new DeliveryError(code, detail);
};
var assertManifest = (manifest) => {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    fail("DELIVERY_MANIFEST_EMPTY", "\u6E05\u5355\u4E0D\u80FD\u4E3A\u7A7A");
  }
  const seen = /* @__PURE__ */ new Set();
  for (let index = 0; index < manifest.length; index += 1) {
    const entry = manifest[index];
    const label = `manifest[${index}]`;
    const path = entry.path;
    if (typeof path !== "string" || path === "" || isAbsolutePath(path) || hasParentSegment(path)) {
      fail("DELIVERY_MANIFEST_PATH_INVALID", `${label}.path \u975E\u6CD5: ${String(path)}`);
    }
    if (seen.has(path)) fail("DELIVERY_MANIFEST_PATH_INVALID", `${label}.path \u91CD\u590D: ${path}`);
    seen.add(path);
    const digest = entry.digest;
    if (typeof digest !== "string" || digest.length < 8 || !isHex(digest)) {
      fail("DELIVERY_MANIFEST_DIGEST_INVALID", `${label}.digest \u975E\u6CD5: ${String(digest)}`);
    }
    const size = entry.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      fail("DELIVERY_MANIFEST_SIZE_INVALID", `${label}.size \u975E\u6CD5: ${String(size)}`);
    }
  }
};
var applyTransition = (pkg, input, spec) => {
  if (DELIVERY_TERMINAL_STATES.includes(pkg.state)) {
    fail("DELIVERY_PACKAGE_CLOSED", `\u5305 ${pkg.packageId} \u5DF2\u662F\u7EC8\u6001 ${pkg.state}\uFF0C\u4E0D\u53EF\u518D\u8FC1\u79FB`);
  }
  if (input.expectedRevision !== pkg.revision) {
    fail("DELIVERY_PACKAGE_REVISION_STALE", `\u671F\u671B\u4FEE\u8BA2 ${input.expectedRevision}\uFF0C\u5B9E\u9645 ${pkg.revision}`);
  }
  if (!spec.from.includes(pkg.state)) {
    fail("DELIVERY_STATE_INVALID", `\u72B6\u6001 ${pkg.state} \u4E0D\u53EF\u8FC1\u79FB\u5230 ${spec.to}`);
  }
  const entry = spec.note === void 0 ? { at: input.at, actor: input.actor, action: spec.action } : { at: input.at, actor: input.actor, action: spec.action, note: spec.note };
  const next = {
    packageId: pkg.packageId,
    name: pkg.name,
    version: pkg.version,
    revision: pkg.revision + 1,
    state: spec.to,
    manifest: pkg.manifest,
    sealedAt: pkg.sealedAt,
    createdBy: pkg.createdBy,
    history: [...pkg.history, entry]
  };
  if (spec.supersededBy !== void 0) next.supersededBy = spec.supersededBy;
  return next;
};
var ANY_OPEN_STATE = ["SEALED", "DELIVERED", "RECEIVED"];
function sealPackage(input) {
  assertManifest(input.manifest);
  return {
    packageId: input.packageId,
    name: input.name,
    version: 1,
    revision: 1,
    state: "SEALED",
    manifest: [...input.manifest],
    sealedAt: input.now,
    createdBy: input.actor,
    history: [{ at: input.now, actor: input.actor, action: "seal" }]
  };
}
function sealNextVersion(previous, input) {
  if (DELIVERY_TERMINAL_STATES.includes(previous.state)) {
    fail("DELIVERY_PACKAGE_CLOSED", `\u5305 ${previous.packageId} \u5DF2\u662F\u7EC8\u6001 ${previous.state}\uFF0C\u4E0D\u53EF\u66FF\u4EE3`);
  }
  assertManifest(input.manifest);
  const superseded = applyTransition(
    previous,
    { expectedRevision: previous.revision, at: input.now, actor: input.actor },
    { action: "supersede", from: ANY_OPEN_STATE, to: "SUPERSEDED", supersededBy: input.packageId, note: `\u88AB ${input.packageId} \u66FF\u4EE3` }
  );
  const next = {
    packageId: input.packageId,
    name: previous.name,
    version: previous.version + 1,
    revision: 1,
    state: "SEALED",
    manifest: [...input.manifest],
    sealedAt: input.now,
    createdBy: input.actor,
    history: [{ at: input.now, actor: input.actor, action: "seal", note: `\u66FF\u4EE3 ${previous.packageId}` }]
  };
  return { next, superseded };
}
function markDelivered(pkg, input) {
  return applyTransition(pkg, input, { action: "deliver", from: ["SEALED"], to: "DELIVERED" });
}
function markReceived(pkg, input) {
  if (typeof input.receiverEvidence !== "string" || input.receiverEvidence.trim() === "") {
    fail("RECEIVER_EVIDENCE_REQUIRED", `\u5305 ${pkg.packageId} \u63A5\u6536\u9700\u8981\u63A5\u6536\u65B9\u8BC1\u636E`);
  }
  return applyTransition(pkg, input, { action: "receive", from: ["DELIVERED"], to: "RECEIVED", note: `\u8BC1\u636E ${input.receiverEvidence}` });
}
function withdrawDeliveryPackage(pkg, input) {
  return applyTransition(pkg, input, { action: "withdraw", from: ANY_OPEN_STATE, to: "WITHDRAWN", note: input.reason });
}
function supersedePackage(pkg, input) {
  return applyTransition(pkg, input, { action: "supersede", from: ANY_OPEN_STATE, to: "SUPERSEDED", supersededBy: input.supersededBy, note: `\u88AB ${input.supersededBy} \u66FF\u4EE3` });
}
function canDownload(pkg, input) {
  if (!input.authorized) return { ok: false, code: "DOWNLOAD_NOT_AUTHORIZED" };
  if (pkg.state === "WITHDRAWN") return { ok: false, code: "DELIVERY_WITHDRAWN" };
  return { ok: true, historical: pkg.state === "SUPERSEDED" };
}

// src/delivery/delivery-facts.ts
var DELIVERY_FACT_AXES = ["knowledgeState", "audienceRelease", "qcUat", "clinicalApproval"];
var KNOWLEDGE_STATES = ["CANDIDATE", "ACTIVE", "CONFLICT", "SUPERSEDED", "REVOKED"];
var QC_UAT_STATES = ["NOT_RUN", "PASSED", "FAILED"];
var CLINICAL_APPROVALS = ["NOT_SUBMITTED", "APPROVED", "REJECTED"];
var isPlainObject8 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var pickEnum = (value, allowed) => {
  if (typeof value !== "string") return void 0;
  return allowed.find((candidate) => candidate === value);
};
var pickAudienceRelease = (value) => {
  if (!isPlainObject8(value) || typeof value.released !== "boolean") return void 0;
  const fact = { released: value.released };
  if (typeof value.revision === "number") fact.revision = value.revision;
  return fact;
};
function pickDeliveryFacts(value) {
  const source = isPlainObject8(value) ? value : {};
  const facts = {};
  const knowledgeState = pickEnum(source.knowledgeState, KNOWLEDGE_STATES);
  if (knowledgeState !== void 0) facts.knowledgeState = knowledgeState;
  const audienceRelease = pickAudienceRelease(source.audienceRelease);
  if (audienceRelease !== void 0) facts.audienceRelease = audienceRelease;
  const qcUat = pickEnum(source.qcUat, QC_UAT_STATES);
  if (qcUat !== void 0) facts.qcUat = qcUat;
  const clinicalApproval = pickEnum(source.clinicalApproval, CLINICAL_APPROVALS);
  if (clinicalApproval !== void 0) facts.clinicalApproval = clinicalApproval;
  return facts;
}
function factsComplete(facts) {
  return {
    knowledgeState: facts.knowledgeState !== void 0,
    audienceRelease: facts.audienceRelease !== void 0,
    qcUat: facts.qcUat !== void 0,
    clinicalApproval: facts.clinicalApproval !== void 0
  };
}

// src/delivery/change-classification.ts
var CHANGE_CLASSES = ["input", "structure", "rule", "code", "result", "environment"];
var compareClass = (name, before, after) => {
  if (before === null || after === null) {
    return { kind: "INCOMPARABLE", side: before === null ? "before" : "after" };
  }
  return before === after ? { kind: "EQUAL" } : { kind: "CHANGED" };
};
function classifyChange(before, after) {
  const report = { classes: [], incomparable: [], hashEqualButNotEquivalent: false };
  let knownAllEqual = true;
  for (const name of CHANGE_CLASSES) {
    const outcome = compareClass(name, before[name], after[name]);
    if (outcome.kind === "CHANGED") {
      report.classes.push(name);
      knownAllEqual = false;
    }
    if (outcome.kind === "INCOMPARABLE") {
      report.incomparable.push({ class: name, reason: `${outcome.side}.${name} \u672A\u77E5\uFF0C\u8BE5\u7C7B\u4E0D\u53EF\u6BD4\u8F83` });
    }
  }
  report.hashEqualButNotEquivalent = knownAllEqual && report.incomparable.length > 0;
  return report;
}

// src/delivery/ready-condition.ts
function assessReadiness(counts, condition) {
  const expected = counts.expected;
  const denominatorKnown = expected !== null;
  const expectedUsable = expected !== null && expected > 0;
  const expectedRate = expectedUsable ? counts.received / expected : null;
  const checkedRate = expectedUsable ? counts.checked / expected : null;
  const exceptions = new Set(condition.approvedExceptions ?? []);
  const uncoveredReason = new Map(counts.uncovered.map((entry) => [entry.item, entry.reason]));
  const unmet = [];
  for (const item of condition.required) {
    const reason = uncoveredReason.get(item);
    if (reason === void 0 || exceptions.has(item)) continue;
    unmet.push({ item, reason });
  }
  return {
    conditionVersion: condition.version,
    denominatorKnown,
    showPercentage: expectedUsable,
    expectedRate,
    checkedRate,
    ready: denominatorKnown && unmet.length === 0,
    unmet
  };
}

// src/delivery/recall-channel.ts
var RECALL_CHANNEL_RESERVE = 1;
function createRecallChannel() {
  const pending = [];
  const toQueueItem = (request) => ({
    id: request.id,
    tenantId: request.tenantId,
    class: "recall",
    cost: request.cost ?? 1,
    ...request.deadline === void 0 ? {} : { deadline: request.deadline },
    enqueuedAt: request.enqueuedAt
  });
  return {
    reserve: RECALL_CHANNEL_RESERVE,
    enqueueRecall(request) {
      pending.push({ ...request });
      return true;
    },
    dequeueRecall() {
      return pending.shift();
    },
    pending: () => pending.length,
    toQueueItems: () => pending.map(toQueueItem)
  };
}

// src/delivery/fair-queue.ts
var FairQueueError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var fail2 = (detail) => {
  throw new FairQueueError("FAIR_QUEUE_POLICY_INVALID", detail);
};
var isNonNegativeInteger = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
var isNonNegativeNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
var assertPolicyValid = (snapshot, policy) => {
  for (const [tenantId, quota] of policy.tenants) {
    if (typeof quota.weight !== "number" || !Number.isFinite(quota.weight) || quota.weight <= 0) {
      fail2(`\u79DF\u6237 ${tenantId} \u6743\u91CD\u5FC5\u987B\u4E3A\u6B63\u6570: ${String(quota.weight)}`);
    }
    if (!isNonNegativeInteger(quota.quota)) fail2(`\u79DF\u6237 ${tenantId} \u914D\u989D\u975E\u6CD5: ${String(quota.quota)}`);
  }
  if (!isNonNegativeInteger(policy.reserved.critical)) fail2(`critical \u9884\u7559\u975E\u6CD5: ${String(policy.reserved.critical)}`);
  if (!isNonNegativeInteger(policy.reserved.verification)) fail2(`verification \u9884\u7559\u975E\u6CD5: ${String(policy.reserved.verification)}`);
  if (policy.reserveRecallSlot !== void 0 && typeof policy.reserveRecallSlot !== "boolean") {
    fail2(`reserveRecallSlot \u975E\u6CD5: ${String(policy.reserveRecallSlot)}`);
  }
  const capacity = snapshot.capacity;
  const capacityFields = [
    ["concurrencySlots", capacity.concurrencySlots],
    ["tokenBudget", capacity.tokenBudget],
    ["toolSlots", capacity.toolSlots],
    ["storageSlots", capacity.storageSlots]
  ];
  for (const [field, value] of capacityFields) {
    if (!isNonNegativeNumber(value)) fail2(`\u5BB9\u91CF ${field} \u975E\u6CD5: ${String(value)}`);
  }
  for (const item of snapshot.items) {
    if (!isNonNegativeNumber(item.cost)) fail2(`\u6761\u76EE ${item.id} cost \u975E\u6CD5: ${String(item.cost)}`);
    if (typeof item.enqueuedAt !== "number" || !Number.isFinite(item.enqueuedAt)) {
      fail2(`\u6761\u76EE ${item.id} enqueuedAt \u975E\u6CD5: ${String(item.enqueuedAt)}`);
    }
  }
};
var compareItems = (a, b) => {
  const deadlineA = a.deadline ?? Number.POSITIVE_INFINITY;
  const deadlineB = b.deadline ?? Number.POSITIVE_INFINITY;
  if (deadlineA !== deadlineB) return deadlineA - deadlineB;
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
var groupByTenant = (items) => {
  const queues = /* @__PURE__ */ new Map();
  for (const item of items) {
    const queue = queues.get(item.tenantId);
    if (queue === void 0) queues.set(item.tenantId, [item]);
    else queue.push(item);
  }
  for (const queue of queues.values()) queue.sort(compareItems);
  return queues;
};
var admitItem = (item, state) => {
  const toolSlots = item.class === "verification" || item.class === "learning" ? 1 : 0;
  const storageSlots = item.class === "ingest" ? 1 : 0;
  if (state.remainingCapacity.concurrencySlots < 1) return false;
  if (state.remainingCapacity.tokenBudget < item.cost) return false;
  if (state.remainingCapacity.toolSlots < toolSlots) return false;
  if (state.remainingCapacity.storageSlots < storageSlots) return false;
  state.remainingCapacity.concurrencySlots -= 1;
  state.remainingCapacity.tokenBudget -= item.cost;
  state.remainingCapacity.toolSlots -= toolSlots;
  state.remainingCapacity.storageSlots -= storageSlots;
  state.admitted.push(item.id);
  state.spentCost.set(item.tenantId, (state.spentCost.get(item.tenantId) ?? 0) + item.cost);
  state.admittedCount.set(item.tenantId, (state.admittedCount.get(item.tenantId) ?? 0) + 1);
  return true;
};
var admitReserved = (queues, itemClass, slots, state) => {
  const candidates = [...queues.values()].flatMap((queue) => queue.filter((item) => item.class === itemClass)).sort(compareItems);
  let used = 0;
  for (const item of candidates) {
    if (used >= slots) break;
    if (!admitItem(item, state)) continue;
    const queue = queues.get(item.tenantId);
    const index = queue?.findIndex((candidate) => candidate.id === item.id) ?? -1;
    if (queue !== void 0 && index >= 0) queue.splice(index, 1);
    used += 1;
  }
};
var pickNextTenant = (queues, policy, state) => {
  let best = null;
  let bestKey = -1;
  let bestWeight = -1;
  for (const [tenantId, queue] of queues) {
    const head = queue[0];
    if (head === void 0) continue;
    const quota = policy.tenants.get(tenantId);
    const weight = quota === void 0 ? 0 : quota.weight;
    const denominator = (state.spentCost.get(tenantId) ?? 0) + head.cost;
    const key = denominator <= 0 ? Number.POSITIVE_INFINITY : weight / denominator;
    if (key > bestKey || key === bestKey && (weight > bestWeight || weight === bestWeight && (best === null || tenantId < best))) {
      best = tenantId;
      bestKey = key;
      bestWeight = weight;
    }
  }
  return best;
};
var runFairDistribution = (queues, policy, state) => {
  for (; ; ) {
    const tenantId = pickNextTenant(queues, policy, state);
    if (tenantId === null) return;
    const queue = queues.get(tenantId);
    const head = queue?.[0];
    if (queue === void 0 || head === void 0) return;
    const quota = policy.tenants.get(tenantId);
    const quotaLimit = quota === void 0 ? 0 : quota.quota;
    if ((state.admittedCount.get(tenantId) ?? 0) >= quotaLimit) {
      for (const item of queue.splice(0)) state.deferred.push({ id: item.id, reason: "OVER_QUOTA" });
      continue;
    }
    if (admitItem(head, state)) {
      queue.shift();
      continue;
    }
    if (state.remainingCapacity.concurrencySlots <= 0) {
      for (const [remainingTenantId, remainingQueue] of queues) {
        const remainingQuota = policy.tenants.get(remainingTenantId);
        const remainingLimit = remainingQuota === void 0 ? 0 : remainingQuota.quota;
        const overQuota = (state.admittedCount.get(remainingTenantId) ?? 0) >= remainingLimit;
        for (const item of remainingQueue.splice(0)) {
          state.deferred.push({ id: item.id, reason: overQuota ? "OVER_QUOTA" : "BACKPRESSURE" });
        }
      }
      return;
    }
    queue.shift();
    state.deferred.push({ id: head.id, reason: "NO_CAPACITY" });
  }
};
function scheduleFair(snapshot, policy) {
  assertPolicyValid(snapshot, policy);
  const queues = groupByTenant(snapshot.items);
  const state = {
    remainingCapacity: { ...snapshot.capacity },
    spentCost: /* @__PURE__ */ new Map(),
    admittedCount: /* @__PURE__ */ new Map(),
    admitted: [],
    deferred: []
  };
  const recallPending = snapshot.items.some((item) => item.class === "recall");
  if (policy.reserveRecallSlot !== false && recallPending) {
    admitReserved(queues, "recall", RECALL_CHANNEL_RESERVE, state);
  }
  admitReserved(queues, "critical", policy.reserved.critical, state);
  admitReserved(queues, "verification", policy.reserved.verification, state);
  runFairDistribution(queues, policy, state);
  const totalAdmittedCost = [...state.spentCost.values()].reduce((sum, cost) => sum + cost, 0);
  const tenantIds = [...queues.keys()].sort();
  const tenantOfItem = new Map(snapshot.items.map((entry) => [entry.id, entry.tenantId]));
  const perTenant = tenantIds.map((tenantId) => {
    const admitted = state.admittedCount.get(tenantId) ?? 0;
    const cost = state.spentCost.get(tenantId) ?? 0;
    return {
      tenantId,
      admitted,
      queued: state.deferred.filter((entry) => tenantOfItem.get(entry.id) === tenantId).length,
      share: totalAdmittedCost > 0 ? cost / totalAdmittedCost : 0
    };
  });
  return {
    admitted: state.admitted,
    deferred: state.deferred,
    backpressure: state.deferred.some((entry) => entry.reason === "BACKPRESSURE"),
    perTenant
  };
}

// src/delivery/workload-queues.ts
var WorkloadQueueError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var CLASS_ORDER = ["interactive", "batch"];
var fail3 = (detail) => {
  throw new WorkloadQueueError("WORKLOAD_QUEUE_INPUT_INVALID", detail);
};
var isNonNegativeInteger2 = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
var isNonNegativeNumber2 = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
var isWorkloadClass = (value) => value === "interactive" || value === "batch";
var assertInputValid = (items, policy) => {
  for (const workload of CLASS_ORDER) {
    const capacity = policy.classes?.[workload];
    if (capacity === void 0) fail3(`\u7F3A\u5C11\u7C7B\u522B\u5BB9\u91CF: ${workload}`);
    if (!isNonNegativeInteger2(capacity.concurrencySlots)) {
      fail3(`\u7C7B\u522B ${workload} \u5E76\u53D1\u69FD\u975E\u6CD5: ${String(capacity.concurrencySlots)}`);
    }
    if (!isNonNegativeNumber2(capacity.tokenBudget)) {
      fail3(`\u7C7B\u522B ${workload} token \u9884\u7B97\u975E\u6CD5: ${String(capacity.tokenBudget)}`);
    }
    if (!isNonNegativeInteger2(capacity.maxInflightPerTenant)) {
      fail3(`\u7C7B\u522B ${workload} \u5355\u79DF\u6237\u5728\u9014\u4E0A\u9650\u975E\u6CD5: ${String(capacity.maxInflightPerTenant)}`);
    }
    const starvationMs = policy.starvationMs?.[workload];
    if (!isNonNegativeNumber2(starvationMs)) fail3(`\u7C7B\u522B ${workload} \u997F\u6B7B\u9608\u503C\u975E\u6CD5: ${String(starvationMs)}`);
  }
  if (!isNonNegativeNumber2(policy.horizonMs)) fail3(`\u6A21\u62DF\u7A97\u53E3\u975E\u6CD5: ${String(policy.horizonMs)}`);
  for (const item of items) {
    if (!isWorkloadClass(item.workload)) fail3(`\u6761\u76EE ${item.id} \u5DE5\u4F5C\u8D1F\u8F7D\u7C7B\u522B\u975E\u6CD5: ${String(item.workload)}`);
    if (!isNonNegativeNumber2(item.enqueuedAt)) fail3(`\u6761\u76EE ${item.id} enqueuedAt \u975E\u6CD5: ${String(item.enqueuedAt)}`);
    if (!isNonNegativeNumber2(item.serviceMs)) fail3(`\u6761\u76EE ${item.id} serviceMs \u975E\u6CD5: ${String(item.serviceMs)}`);
    if (!isNonNegativeNumber2(item.cost)) fail3(`\u6761\u76EE ${item.id} cost \u975E\u6CD5: ${String(item.cost)}`);
  }
};
var compareItems2 = (a, b) => {
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
var percentile = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p / 100 * sorted.length)));
  return sorted[rank - 1];
};
var pickTenant = (state, capacity) => {
  let best = null;
  let bestSeq = Number.POSITIVE_INFINITY;
  for (const [tenantId, queue] of state.queues) {
    const head = queue[0];
    if (head === void 0) continue;
    if ((state.inflight.get(tenantId) ?? 0) >= capacity.maxInflightPerTenant) continue;
    if (state.tokens < head.cost) continue;
    const seq = state.lastServed.get(tenantId) ?? -1;
    if (seq < bestSeq || seq === bestSeq && (best === null || tenantId < best)) {
      best = tenantId;
      bestSeq = seq;
    }
  }
  return best;
};
function simulateClass(workload, items, capacity, policy) {
  const horizon = policy.horizonMs;
  const undelivered = [...items].sort(compareItems2);
  const state = {
    queues: /* @__PURE__ */ new Map(),
    inflight: /* @__PURE__ */ new Map(),
    lastServed: /* @__PURE__ */ new Map(),
    running: [],
    tokens: capacity.tokenBudget,
    servedSeq: 0,
    busyMs: 0,
    dispatched: []
  };
  let nextIndex = 0;
  let time = 0;
  const enqueueDue = () => {
    while (nextIndex < undelivered.length && undelivered[nextIndex].enqueuedAt <= time) {
      const item = undelivered[nextIndex];
      nextIndex += 1;
      const queue = state.queues.get(item.tenantId);
      if (queue === void 0) state.queues.set(item.tenantId, [item]);
      else queue.push(item);
    }
  };
  const retire = () => {
    if (state.running.length === 0) return;
    const active = [];
    for (const run of state.running) {
      if (run.endAt > time) {
        active.push(run);
        continue;
      }
      state.inflight.set(run.tenantId, Math.max(0, (state.inflight.get(run.tenantId) ?? 1) - 1));
    }
    state.running = active;
  };
  for (; ; ) {
    enqueueDue();
    retire();
    for (; ; ) {
      if (state.running.length >= capacity.concurrencySlots) break;
      const tenantId = pickTenant(state, capacity);
      if (tenantId === null) break;
      const queue = state.queues.get(tenantId);
      const item = queue?.shift();
      if (queue === void 0 || item === void 0) break;
      const startAt = time;
      const waitMs = startAt - item.enqueuedAt;
      state.tokens -= item.cost;
      state.inflight.set(tenantId, (state.inflight.get(tenantId) ?? 0) + 1);
      state.servedSeq += 1;
      state.lastServed.set(tenantId, state.servedSeq);
      state.running.push({ endAt: startAt + item.serviceMs, tenantId });
      state.busyMs += Math.min(item.serviceMs, Math.max(0, horizon - startAt));
      state.dispatched.push({ id: item.id, tenantId, workload, startAt, waitMs });
      retire();
    }
    const nextDue = nextIndex < undelivered.length ? undelivered[nextIndex].enqueuedAt : Number.POSITIVE_INFINITY;
    const nextEnd = state.running.length > 0 ? state.running.reduce((min, run) => Math.min(min, run.endAt), Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
    const nextTime = Math.min(nextDue, nextEnd);
    if (!Number.isFinite(nextTime) || nextTime > horizon || nextTime <= time) break;
    time = nextTime;
  }
  const pending = [];
  const remaining = [...state.queues.values()].flatMap((queue) => queue);
  for (const item of [...remaining, ...undelivered.slice(nextIndex)].sort(compareItems2)) {
    let reason;
    if (item.enqueuedAt > horizon) reason = "HORIZON";
    else if (state.tokens < item.cost) reason = "TOKEN_BUDGET";
    else if ((state.inflight.get(item.tenantId) ?? 0) >= capacity.maxInflightPerTenant) reason = "TENANT_CAPACITY";
    else reason = "CLASS_CAPACITY";
    pending.push({ id: item.id, tenantId: item.tenantId, workload, reason });
  }
  state.dispatched.sort((a, b) => a.startAt !== b.startAt ? a.startAt - b.startAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const utilization = horizon > 0 && capacity.concurrencySlots > 0 ? Math.min(1, state.busyMs / (capacity.concurrencySlots * horizon)) : null;
  return { dispatched: state.dispatched, pending, utilization };
}
var starvationRate = (dispatched, pending, thresholdMs) => {
  const total = dispatched.length + pending.length;
  if (total === 0) return null;
  const starved = dispatched.filter((item) => item.waitMs > thresholdMs).length + pending.length;
  return starved / total;
};
function scheduleWorkloads(items, policy) {
  assertInputValid(items, policy);
  const dispatched = [];
  const pending = [];
  const classes = [];
  for (const workload of CLASS_ORDER) {
    const classItems = items.filter((item) => item.workload === workload);
    const result = simulateClass(workload, classItems, policy.classes[workload], policy);
    dispatched.push(...result.dispatched);
    pending.push(...result.pending);
    const waits = result.dispatched.map((item) => item.waitMs);
    classes.push({
      workload,
      dispatched: result.dispatched.length,
      pending: result.pending.length,
      p95WaitMs: percentile(waits, 95),
      maxWaitMs: waits.length > 0 ? Math.max(...waits) : null,
      starvationRate: starvationRate(result.dispatched, result.pending, policy.starvationMs[workload]),
      utilization: result.utilization
    });
  }
  const tenantIds = [...new Set(items.map((item) => item.tenantId))].sort();
  const perTenant = tenantIds.map((tenantId) => {
    const tenantDispatched = dispatched.filter((item) => item.tenantId === tenantId);
    const tenantPending = pending.filter((item) => item.tenantId === tenantId);
    const total = tenantDispatched.length + tenantPending.length;
    const starved = tenantDispatched.filter((item) => item.waitMs > policy.starvationMs[item.workload]).length + tenantPending.length;
    return {
      tenantId,
      dispatched: tenantDispatched.length,
      pending: tenantPending.length,
      p95WaitMs: percentile(tenantDispatched.map((item) => item.waitMs), 95),
      starvationRate: total === 0 ? null : starved / total
    };
  });
  return { dispatched, pending, metrics: { classes, perTenant } };
}

// src/delivery/recall-impact.ts
var RecallImpactError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var deepFreeze6 = (value) => {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze6(item);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze6(item);
  }
  return Object.freeze(value);
};
var hasText2 = (value) => typeof value === "string" && value.trim() !== "";
var normalizedRef = (value) => value.trim();
var normalizedText = (value) => hasText2(value) ? value.trim() : void 0;
var defectKeyOf = (defect) => {
  const parts = [];
  if (hasText2(defect.programRef)) parts.push(`program:${defect.programRef}`);
  for (const rule of defect.ruleRefs ?? []) {
    if (hasText2(rule)) parts.push(`rule:${rule}`);
  }
  if (hasText2(defect.environmentVersion)) parts.push(`environment:${defect.environmentVersion}`);
  return parts.join("|");
};
function buildRecallImpact(input) {
  const defect = input.defect;
  const defectProgram = normalizedText(defect.programRef);
  const defectEnvironment = normalizedText(defect.environmentVersion);
  const wantsProgram = defectProgram !== void 0;
  const wantsEnvironment = defectEnvironment !== void 0;
  const wantedRules = (defect.ruleRefs ?? []).filter((rule) => hasText2(rule));
  if (!wantsProgram && wantedRules.length === 0 && !wantsEnvironment) {
    throw new RecallImpactError("RECALL_DEFECT_REF_EMPTY", "\u7F3A\u9677\u672A\u7ED9\u51FA\u7A0B\u5E8F\u3001\u89C4\u5219\u3001\u73AF\u5883\u7248\u672C\u4EFB\u4E00\u7C7B\u5F15\u7528");
  }
  const wantedRuleSet = new Set(wantedRules.map((rule) => normalizedRef(rule)));
  const unknown = /* @__PURE__ */ new Set();
  const impacted = [];
  for (const delivery of input.deliveries) {
    const matchedBy = [];
    const addMatchedBy = (entry) => {
      if (!matchedBy.includes(entry)) matchedBy.push(entry);
    };
    if (wantsProgram) {
      const artifactProgram = normalizedText(delivery.facts.programRef);
      if (artifactProgram === void 0) unknown.add(delivery.deliveryId);
      else if (artifactProgram === defectProgram) addMatchedBy(`program:${artifactProgram}`);
    }
    if (wantedRuleSet.size > 0) {
      const artifactRules = delivery.facts.ruleRefs ?? [];
      if (artifactRules.length === 0) unknown.add(delivery.deliveryId);
      const artifactRuleSet = new Set(artifactRules.map((rule) => normalizedRef(rule)));
      for (const rule of wantedRuleSet) {
        if (artifactRuleSet.has(rule)) addMatchedBy(`rule:${rule}`);
      }
    }
    if (wantsEnvironment) {
      const artifactEnvironment = normalizedText(delivery.facts.environmentVersion);
      if (artifactEnvironment === void 0) unknown.add(delivery.deliveryId);
      else if (artifactEnvironment === defectEnvironment) addMatchedBy(`environment:${artifactEnvironment}`);
    }
    if (matchedBy.length > 0) {
      impacted.push({
        deliveryId: delivery.deliveryId,
        runId: delivery.runId ?? null,
        recipients: [...delivery.recipients],
        matchedBy,
        alreadyWithdrawn: delivery.state === "WITHDRAWN"
      });
    }
  }
  return deepFreeze6({
    defectKey: defectKeyOf(defect),
    impacted,
    impactedRuns: [...new Set(impacted.flatMap((entry) => entry.runId === null ? [] : [entry.runId]))].sort(),
    recipients: [...new Set(impacted.flatMap((entry) => [...entry.recipients]))].sort(),
    unknown: [...unknown].sort()
  });
}

// src/delivery/external-handoff.ts
var ExternalHandoffError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var HANDOFF_STAGES = ["GENERATED", "SENT", "RECEIVED", "COUNTERPARTY_PROCESSED", "RETURN_VERIFIED"];
var deepFreeze7 = (value) => {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze7(item);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze7(item);
  }
  return Object.freeze(value);
};
var hasText3 = (value) => typeof value === "string" && value.trim() !== "";
function createHandoff(init) {
  const missing = ["handoffId", "workId", "counterpart", "artifactDigest", "at", "evidenceRef"].filter((key) => !hasText3(init[key]));
  if (missing.length > 0) {
    throw new ExternalHandoffError("EXTERNAL_HANDOFF_INPUT_INVALID", `\u5FC5\u586B\u9879\u7F3A\u5931: ${missing.join(", ")}`);
  }
  return deepFreeze7({
    handoffId: init.handoffId,
    workId: init.workId,
    counterpart: init.counterpart,
    artifactDigest: init.artifactDigest,
    mode: "manual-import-export",
    stages: { GENERATED: { at: init.at, evidenceRef: init.evidenceRef } }
  });
}
var sameEvidence = (entry, evidence) => entry.at === evidence.at && entry.evidenceRef === evidence.evidenceRef && entry.note === evidence.note;
function recordHandoffStage(record, stage, evidence) {
  const nextIndex = HANDOFF_STAGES.indexOf(stage);
  if (nextIndex < 0) {
    throw new ExternalHandoffError("EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER", `\u672A\u77E5\u4EA4\u63A5\u9636\u6BB5 ${stage}`);
  }
  const existing = record.stages[stage];
  if (existing !== void 0) {
    if (sameEvidence(existing, evidence)) return record;
    throw new ExternalHandoffError("EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH", `\u9636\u6BB5 ${stage} \u5DF2\u7559\u75D5\u4E14\u672C\u6B21\u8BC1\u636E\u4E0D\u540C`);
  }
  let currentIndex = -1;
  for (let index = 0; index < HANDOFF_STAGES.length; index += 1) {
    if (record.stages[HANDOFF_STAGES[index]] !== void 0) currentIndex = index;
  }
  if (nextIndex !== currentIndex + 1) {
    throw new ExternalHandoffError("EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER", `\u9636\u6BB5 ${stage} \u4E0D\u53EF\u5728 ${currentIndex < 0 ? "\u65E0\u7559\u75D5" : HANDOFF_STAGES[currentIndex]} \u4E4B\u540E\u76F4\u63A5\u63A8\u8FDB`);
  }
  const entry = evidence.note === void 0 ? { at: evidence.at, evidenceRef: evidence.evidenceRef } : { at: evidence.at, evidenceRef: evidence.evidenceRef, note: evidence.note };
  return deepFreeze7({ ...record, stages: { ...record.stages, [stage]: entry } });
}
function verifyReturn(record, input) {
  if (input.artifactDigest !== record.artifactDigest) {
    return { ok: false, code: "EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH" };
  }
  if (record.stages.RETURN_VERIFIED === void 0) {
    return { ok: false, code: "EXTERNAL_HANDOFF_RETURN_EVIDENCE_MISSING" };
  }
  return { ok: true };
}
function handoffReconciliation(records) {
  const complete = [];
  const awaitingCounterparty = [];
  const lostReceipt = [];
  for (const record of records) {
    if (HANDOFF_STAGES.every((stage) => record.stages[stage] !== void 0)) {
      complete.push(record.handoffId);
    } else if (record.stages.SENT !== void 0 && record.stages.RECEIVED === void 0) {
      lostReceipt.push(record.handoffId);
    } else {
      awaitingCounterparty.push(record.handoffId);
    }
  }
  return deepFreeze7({ complete, awaitingCounterparty, lostReceipt });
}

// src/input-change/apply-event.ts
var commitEvent = (state, event, changes, effects) => {
  const next = copyInputChangeState({
    ...state,
    ...changes,
    events: [...state.events, event],
    lastEffectiveSeq: event.effectiveSeq
  });
  return { ok: true, state: freezeInputChangeState(next), effects };
};
var applyReplaceOrScope = (state, event) => {
  const oldGeneration = findInputGeneration(state, state.activeGeneration);
  if (!oldGeneration) return { ok: false, code: "INPUT_CHANGE_GENERATION_STALE" };
  const nextGeneration = state.activeGeneration + 1;
  const sealsActive = oldGeneration.state === "ACTIVE";
  const sealedOld = sealsActive ? { ...oldGeneration, state: "SEALED", sealedAt: event.at, supersededBy: nextGeneration } : oldGeneration;
  const opened = {
    generation: nextGeneration,
    baselineDigest: event.sourceRevision,
    state: "ACTIVE",
    createdAt: event.at
  };
  const effects = {
    generationChanged: true,
    ...sealsActive ? { sealedGeneration: state.activeGeneration } : {},
    consumptionBlockedGenerations: [state.activeGeneration],
    pausedSteps: [],
    budgetRefunded: 0,
    notices: sealsActive ? ["GENERATION_SEALED"] : []
  };
  return commitEvent(state, event, {
    activeGeneration: nextGeneration,
    generations: [
      ...state.generations.map((record) => record.generation === oldGeneration.generation ? sealedOld : record),
      opened
    ]
  }, effects);
};
var applyForceInvalidate = (state, event) => {
  const pausedSteps = (event.affectedStepIds ?? []).map((stepId) => ({ generation: event.generation, stepId }));
  const delivered = (event.delivered ?? []).map((item) => ({
    generation: event.generation,
    packageId: item.packageId,
    version: item.version,
    trace: "PENDING"
  }));
  const effects = {
    generationChanged: false,
    consumptionBlockedGenerations: [state.activeGeneration],
    pausedSteps,
    budgetRefunded: 0,
    notices: ["INPUT_INVALIDATED"]
  };
  if (pausedSteps.length > 0) effects.notices = [...effects.notices, "STEPS_PAUSED"];
  if (delivered.length > 0) effects.notices = [...effects.notices, "DELIVERED_IMPACT_PENDING"];
  return commitEvent(state, event, {
    generations: state.generations.map((record) => record.generation === state.activeGeneration ? { ...record, state: "INVALIDATED" } : record),
    pausedSteps: [...state.pausedSteps, ...pausedSteps],
    deliveredImpact: [...state.deliveredImpact, ...delivered]
  }, effects);
};
function applyInputChange(state, event) {
  if (state.events.some((record) => record.eventId === event.eventId)) {
    throw new InputChangeError("INPUT_CHANGE_EVENT_DUPLICATE", event.eventId);
  }
  if (event.effectiveSeq !== state.lastEffectiveSeq + 1) {
    return { ok: false, code: "INPUT_CHANGE_EVENT_OUT_OF_ORDER" };
  }
  if (event.targetWorkId !== state.workId) {
    return { ok: false, code: "INPUT_CHANGE_TARGET_MISMATCH" };
  }
  if (event.generation !== state.activeGeneration) {
    return { ok: false, code: "INPUT_CHANGE_GENERATION_STALE" };
  }
  if (event.kind === "SOURCE_NEW_VERSION") {
    return commitEvent(state, event, {}, {
      generationChanged: false,
      consumptionBlockedGenerations: [],
      pausedSteps: [],
      budgetRefunded: 0,
      notices: ["SOURCE_NEW_VERSION_AVAILABLE"]
    });
  }
  if (event.kind === "EXPLICIT_REPLACE" || event.kind === "SCOPE_CHANGE") {
    return applyReplaceOrScope(state, event);
  }
  return applyForceInvalidate(state, event);
}

// src/input-change/consumption.ts
function canConsumeHandoff(state, query) {
  const generation = findInputGeneration(state, query.generation);
  if (!generation || generation.state !== "ACTIVE" || query.generation !== state.activeGeneration) {
    return { ok: false, code: "INPUT_GENERATION_INACTIVE" };
  }
  return { ok: true };
}
function canProceedStep(state, query) {
  const generation = findInputGeneration(state, query.generation);
  if (!generation || query.generation !== state.activeGeneration) {
    return { ok: false, code: "INPUT_GENERATION_INACTIVE" };
  }
  const paused = state.pausedSteps.some(
    (step) => step.generation === query.generation && step.stepId === query.stepId
  );
  if (paused) return { ok: false, code: "INPUT_STEP_PAUSED" };
  if (generation.state !== "ACTIVE") return { ok: false, code: "INPUT_GENERATION_INACTIVE" };
  return { ok: true };
}
function canMergeResult(state, query) {
  const generation = findInputGeneration(state, query.fromGeneration);
  if (!generation || generation.state !== "ACTIVE" || query.fromGeneration !== state.activeGeneration) {
    return { ok: false, code: "INPUT_RESULT_MERGE_BLOCKED" };
  }
  return { ok: true };
}

// src/input-change/release-cas.ts
var releaseCasToken = (state) => `${state.activeGeneration}:${state.lastEffectiveSeq}`;
function assertReleaseCas(state, expectedToken) {
  if (expectedToken !== releaseCasToken(state)) {
    return { ok: false, code: "INPUT_RELEASE_CAS_STALE" };
  }
  const generation = findInputGeneration(state, state.activeGeneration);
  if (!generation || generation.state !== "ACTIVE") {
    return { ok: false, code: "INPUT_RELEASE_BLOCKED" };
  }
  return { ok: true, generation: state.activeGeneration, effectiveSeq: state.lastEffectiveSeq };
}

// src/input-change/notices.ts
function inputChangeNotices(state) {
  const notices = [];
  const active = findInputGeneration(state, state.activeGeneration);
  if (active?.state === "ACTIVE" && state.events.some((event) => event.kind === "SOURCE_NEW_VERSION" && event.generation === state.activeGeneration)) {
    notices.push("SOURCE_NEW_VERSION_AVAILABLE");
  }
  if (active?.state === "SEALED") notices.push("GENERATION_SEALED");
  if (active?.state === "INVALIDATED") notices.push("INPUT_INVALIDATED");
  if (state.pausedSteps.length > 0) notices.push("STEPS_PAUSED");
  if (state.deliveredImpact.some((item) => item.trace === "PENDING")) notices.push("DELIVERED_IMPACT_PENDING");
  return Object.freeze(notices);
}
function newRunReference(state) {
  const active = findInputGeneration(state, state.activeGeneration);
  if (!active) throw new InputChangeError("INPUT_CHANGE_GENERATION_STALE", `\u7F3A\u5C11\u5F53\u524D\u4EE3\u6B21 ${state.activeGeneration}`);
  return Object.freeze({
    workId: state.workId,
    generation: active.generation,
    baselineDigest: active.baselineDigest,
    afterEffectiveSeq: state.lastEffectiveSeq
  });
}

// src/operations/recovery-fence.ts
var RecoveryFenceError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
  code;
};
var isNonNegativeInteger3 = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function createRecoveryFence(input) {
  if (!isNonNegativeInteger3(input.epoch)) {
    throw new RecoveryFenceError("RECOVERY_EPOCH_INVALID", `\u4EE3\u6B21\u5FC5\u987B\u4E3A\u975E\u8D1F\u6574\u6570: ${String(input.epoch)}`);
  }
  return {
    epoch: input.epoch,
    phase: "SERVING",
    writers: [...input.writers],
    fencedWriters: /* @__PURE__ */ new Set(),
    externalChecked: false,
    unknownCount: 0,
    updatedAt: null
  };
}
function beginRecovery(fence, at) {
  if (fence.phase !== "SERVING") {
    throw new RecoveryFenceError("RECOVERY_FENCE_INCOMPLETE", `\u4EC5 SERVING \u9636\u6BB5\u53EF\u5F00\u59CB\u6062\u590D\uFF0C\u5F53\u524D ${fence.phase}`);
  }
  return Object.freeze({
    epoch: fence.epoch + 1,
    phase: "DRAINING",
    writers: fence.writers,
    fencedWriters: /* @__PURE__ */ new Set(),
    externalChecked: false,
    unknownCount: 0,
    updatedAt: at
  });
}
function confirmWriterFenced(fence, writerId) {
  if (!fence.writers.includes(writerId)) {
    throw new RecoveryFenceError("RECOVERY_WRITER_UNKNOWN", `\u672A\u77E5\u5199\u5165\u53E3: ${writerId}`);
  }
  if (fence.phase !== "DRAINING") {
    throw new RecoveryFenceError("RECOVERY_FENCE_INCOMPLETE", `\u4EC5 DRAINING \u9636\u6BB5\u53EF\u786E\u8BA4\u5199\u5165\u53E3\u6805\u680F\uFF0C\u5F53\u524D ${fence.phase}`);
  }
  const fencedWriters = /* @__PURE__ */ new Set([...fence.fencedWriters, writerId]);
  return Object.freeze({
    ...fence,
    fencedWriters,
    phase: fencedWriters.size === fence.writers.length ? "RECOVERING" : fence.phase
  });
}
function recordExternalCheck(fence, result) {
  if (!isNonNegativeInteger3(result.unknownCount)) {
    throw new RecoveryFenceError("RECOVERY_FENCE_INCOMPLETE", `unknownCount \u5FC5\u987B\u4E3A\u975E\u8D1F\u6574\u6570: ${String(result.unknownCount)}`);
  }
  if (fence.phase !== "RECOVERING") {
    throw new RecoveryFenceError("RECOVERY_FENCE_INCOMPLETE", `\u4EC5 RECOVERING \u9636\u6BB5\u53EF\u8BB0\u5F55\u5916\u90E8\u6548\u679C\u6838\u5BF9\uFF0C\u5F53\u524D ${fence.phase}`);
  }
  return Object.freeze({ ...fence, externalChecked: result.checked, unknownCount: result.unknownCount });
}
function resumeServing(fence) {
  if (fence.phase !== "RECOVERING") {
    throw new RecoveryFenceError("RECOVERY_FENCE_INCOMPLETE", `\u4EC5 RECOVERING \u9636\u6BB5\u53EF\u6062\u590D\u670D\u52A1\uFF0C\u5F53\u524D ${fence.phase}`);
  }
  const allFenced = fence.fencedWriters.size === fence.writers.length;
  if (!allFenced || !fence.externalChecked || fence.unknownCount !== 0) {
    throw new RecoveryFenceError(
      "RECOVERY_FENCE_INCOMPLETE",
      `\u65E0\u6CD5\u6062\u590D\u670D\u52A1: \u6805\u680F ${fence.fencedWriters.size}/${fence.writers.length}\uFF0C\u5916\u90E8\u6838\u5BF9 ${String(fence.externalChecked)}\uFF0C\u672A\u77E5\u4E8B\u9879 ${String(fence.unknownCount)}`
    );
  }
  return Object.freeze({ ...fence, phase: "SERVING" });
}
function checkPermit(fence, permit) {
  if (permit.epoch === fence.epoch) return fence.phase === "SERVING" ? "ALLOWED" : "REJECTED";
  if (permit.epoch > fence.epoch) return "REJECTED";
  return permit.kind === "receipt" ? "RECONCILE_ONLY" : "REJECTED";
}
function assertBackupRestorable(fence, backup) {
  if (backup.newestFactEpoch > backup.epoch) {
    throw new RecoveryFenceError(
      "BACKUP_STALE_OVER_NEW_FACTS",
      `\u5907\u4EFD\u4EE3\u6B21 ${String(backup.epoch)} \u843D\u540E\u4E8E\u6700\u65B0\u4E8B\u5B9E\u4EE3\u6B21 ${String(backup.newestFactEpoch)}\uFF0C\u6062\u590D\u5C06\u8986\u76D6\u65B0\u4E8B\u5B9E`
    );
  }
}
function redispatchDecision(fence, item) {
  if (item.epoch !== fence.epoch) return "REJECTED";
  if (item.externalEffect === "unknown") return "UNKNOWN";
  return fence.phase === "SERVING" ? "ALLOWED" : "REJECTED";
}

// src/operations/release-ban.ts
var NORMAL_BAN_BLOCKED = ["read", "dispatch", "release", "download"];
var SAFETY_EXTRA_BLOCKED = ["input", "answer"];
function releaseActionEffect(action) {
  if (action.kind === "emergency-ban") {
    const safety = action.level === "safety";
    const blocked = safety ? [...NORMAL_BAN_BLOCKED, ...SAFETY_EXTRA_BLOCKED] : [...NORMAL_BAN_BLOCKED];
    return { kind: action.kind, level: action.level, blocked: new Set(blocked), safetyCancellation: safety };
  }
  return { kind: action.kind, level: action.level, blocked: /* @__PURE__ */ new Set(), safetyCancellation: false };
}
function decideRequest(effect, request) {
  return effect.blocked.has(request.kind) && request.affected ? "BLOCKED_FROZEN_FOR_AUDIT" : "ALLOWED";
}
function settleBannedStep(evidence) {
  if (evidence.oldTreeStopped === null || evidence.sideEffectsProven === null) return "UNKNOWN";
  if (!evidence.oldTreeStopped || !evidence.sideEffectsProven || !evidence.dependenciesChecked) return "HELD";
  return "CONTROLLED_RETRY_ALLOWED";
}
export {
  ACTION_RANGES,
  AUTONOMY_AUDIT_TYPES,
  BASELINE_KEY_PATTERN,
  BudgetLedgerError,
  CHANGE_CLASSES,
  CitationError,
  ContextBudgetError,
  DECISION_PACKAGE_ERROR_CODES,
  DEFAULT_COST_MULTIPLIER_CAP,
  DEFAULT_DECISION_ACTION,
  DEFAULT_SPOT_CHECK_TRIGGER,
  DEFAULT_TIER_POLICY,
  DELIVERY_FACT_AXES,
  DELIVERY_TERMINAL_STATES,
  DISPUTE_LEVELS,
  DISPUTE_ROUND_LIMITS,
  DecisionPackageError,
  DecisionPolicyError,
  DegradeOrderError,
  DeliveryError,
  DisputeError,
  ESCALATION_POSTS,
  EVIDENCE_REF_PATTERN,
  EXPERIENCE_LEVELS,
  EXPERIENCE_THRESHOLDS,
  ExternalHandoffError,
  FROZEN_ROLE_CONTEXT_ERROR,
  FROZEN_ROLE_CONTEXT_SCHEMA,
  FROZEN_ROLE_SOURCE,
  FROZEN_SUPPLIER_ROLE_ALIASES,
  FailureHandoffError,
  FairQueueError,
  FormationError,
  FrozenRoleContextError,
  GLOBAL_CONSERVATIVE_DEFAULT,
  GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION,
  GUIDANCE_DIGEST_STRICT_ENV,
  GUIDANCE_SNAPSHOT_MISMATCH,
  GatewayFailureError,
  GlobalStopError,
  HANDOFF_SCHEMA,
  HANDOFF_STAGES,
  HIGH_APPROVAL_RATE,
  HandoffError,
  INJECTION_RULES,
  InputChangeError,
  IssueLedgerError,
  KNOWN_METADATA_PREFIXES,
  LEVEL_ORDER,
  LaunchPermitError,
  MAX_PLAN_REISSUES,
  MAX_REPAIR_ROUNDS,
  MAX_STEP_ATTEMPTS,
  NO_CONSERVATIVE_DEFAULT_SITUATIONS,
  OPS_02_ELEMENTS,
  ORCHESTRATION_PLAN_SCHEMA,
  OrchestrationPlanError,
  OrchestratorProposalError,
  POST_TIER_ORDER,
  PRODUCER_TRACE_KEY_PATTERNS,
  PROPOSAL_KINDS,
  PlanError,
  PostTierError,
  RECALL_CHANNEL_RESERVE,
  REVIEW_EVIDENCE_KINDS,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_FINDING_STATUSES,
  REVIEW_KINDS,
  RecallImpactError,
  ReconcileError,
  RecoveryFenceError,
  RepairError,
  ReviewFindingError,
  ReviewRunError,
  RoleCredentialError,
  RunError,
  RunLedger,
  SCHEDULER_PROGRESS_V2_FLAG,
  SHORT_REVIEW_MS,
  SUBJECT_DATE_PATTERN,
  SUBJECT_FEATURE_PATTERNS,
  SUBJECT_ID_PATTERNS,
  ScenarioBudgetError,
  SpotCheckError,
  THRESHOLD_REWRITE_PLACEHOLDER,
  ToolSurfaceError,
  WorkloadQueueError,
  adjustedAutonomyLevel,
  advancePackage,
  applyInputChange,
  arbitrationScope,
  assertBackupRestorable,
  assertDataVisible,
  assertDispatchAllowed,
  assertFinalizable,
  assertHandoffAcceptable,
  assertModelSwitchAuthorized,
  assertPlanMatchesRelease,
  assertReconcilable,
  assertReissueAllowed,
  assertReleaseCas,
  assertRetryInputCarriesHandoff,
  assertSummaryRetains,
  assertThresholdsEditable,
  assertToolAllowed,
  assertToolWithinSurface,
  assessReadiness,
  autoSpotCheck,
  autonomyAuditCompleteness,
  beginRecovery,
  buildCostReport,
  buildDecisionPackage,
  buildProducerView,
  buildRecallImpact,
  buildReleaseReceipt,
  buildRepairRequest,
  buildReviewerView,
  buildTrackRecord,
  canConsumeHandoff,
  canDownload,
  canIntegrate,
  canMergeResult,
  canProceedStep,
  cancelFormation,
  capAutonomyLevel,
  capPlanBudget,
  checkCitations,
  checkCostMultiplier,
  checkPermit,
  citationVerdict,
  claimStep,
  classifyChange,
  classifyDispute,
  classifyModelFinish,
  closeBatchNotObserved,
  closeIssue,
  collectReconcileGaps,
  commit,
  compareRequiredVsActual,
  computeGuidanceDigest,
  confirmWriterFenced,
  consumeLaunchPermit,
  contentDigestOf,
  copyFormation,
  copyInputChangeState,
  costMultiplier,
  createBudgetLedger,
  createChangeNote,
  createFormation,
  createFrozenRoleContext,
  createHandoff,
  createLaunchPermitRegistry,
  createNoProgressDetector,
  createRecallChannel,
  createRecoveryFence,
  credentialOrigins,
  decideAutonomy,
  decidePackage,
  decideReleaseTier,
  decideRequest,
  decideTier,
  deepFreezeFormation,
  degradeStep,
  dependencySatisfied,
  detectSubjectLevelData,
  diffDecisionPolicies,
  downgradeOneLevel,
  effectiveMatchOf,
  emptyIssueLedger,
  escalatePackage,
  evidenceRefOf,
  experienceLevelOf,
  expiryDisposition,
  explainAdjudicators,
  extendBudget,
  factsComplete,
  failureHandoffContent,
  findInputGeneration,
  findStep,
  freezeInputChangeState,
  frozenCanonicalJson,
  frozenRoleContextDigest,
  grantLaunchPermit,
  guidanceStrictEnabled,
  handoffReconciliation,
  independenceAccepted,
  initialGlobalStop,
  inputChangeNotices,
  inspectHandoff,
  interventionQuality,
  isEvidenceLocated,
  isReviewCurrent,
  isSatisfied,
  issueRoleCredential,
  lookupRule,
  markDelivered,
  markReceived,
  markStep,
  matchNoConservativeDefaultSituation,
  newRunReference,
  nextDisputeAction,
  nextGatewayAction,
  observationsOfIssue,
  openInputGeneration,
  parseDecisionPolicy,
  parseFinding,
  parseFrozenRoleContext,
  parseHandoff,
  parseOrchestrationPlan,
  parseProposal,
  parseScenarioBudget,
  parseSpotCheckPolicy,
  pickDeliveryFacts,
  planContextLoad,
  planDegradation,
  planMisjudgment,
  planReviewRun,
  quarantine,
  readableFailureMessage,
  readySteps,
  reassignManual,
  reconcileUnknownRun,
  recordBatch,
  recordExternalCheck,
  recordHandoffStage,
  recordInputSpend,
  redactFindingsForProducer,
  redactThresholdRewrites,
  redispatchDecision,
  reevaluate,
  release,
  releaseActionEffect,
  releaseCasToken,
  releaseGlobalStop,
  repairVerdict,
  replaceStep,
  reserve,
  resolveExecutionPlan,
  resolveRoute,
  resolveScenarioDefault,
  resolveUnknownStep,
  resumeServing,
  revisePlan,
  revokeLaunchPermit,
  scanForInjection,
  scanThresholdRewrites,
  scheduleFair,
  scheduleWorkloads,
  schedulerProgressV2Enabled,
  sealHandoff,
  sealNextVersion,
  sealPackage,
  selectAutonomyAuditEvents,
  selectForSpotCheck,
  settleBannedStep,
  shiftAutonomyByTier,
  spotHash,
  stopAdjustedLevel,
  suggestEvidenceAction,
  supersedePackage,
  tierAdjustmentOf,
  toEpochMs,
  trackMetric,
  transition,
  triggerGlobalStop,
  validateAutonomyAuditEvent,
  validateCorrectiveProposal,
  validateFindings,
  validatePlan,
  validateProposal,
  validateSnapshot,
  verifyFrozenRoleContext,
  verifyGuidanceChain,
  verifyReturn,
  verifyRoleCredential,
  verifyUnaffected,
  withdrawDeliveryPackage,
  withdrawPackage
};
//# sourceMappingURL=index.js.map
