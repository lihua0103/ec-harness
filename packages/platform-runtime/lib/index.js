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
};
function resolveExecutionPlan(release) {
  identifier(release.appId);
  identifier(release.version);
  if (!/^[a-f0-9]{64}$/.test(release.runtimeBundleDigest)) throw new PlanError("PLAN_RUNTIME_DIGEST_INVALID");
  const identity = release.identity;
  if (identity !== void 0) validateIdentity(identity);
  const providers = /* @__PURE__ */ new Map();
  for (const provider of release.providers) {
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
  for (const requirement of release.requiredCapabilities) {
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
  const requirements = release.requiredCapabilities.map((requirement) => ({ ...requirement })).sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  if (identity === void 0) {
    const body2 = {
      appId: release.appId,
      appVersion: release.version,
      runtimeBundleDigest: release.runtimeBundleDigest,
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
      appId: release.appId,
      appVersion: release.version,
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
      runtimeBundleDigest: release.runtimeBundleDigest,
      requirements: requirements.map((requirement) => ({ ...requirement })),
      capabilities: capabilities.map(cloneCapability),
      planDigest: digestOf(body2)
    };
  }
  const body = {
    planContractVersion: "2",
    appId: release.appId,
    appVersion: release.version,
    descriptorDigest: identity.descriptorDigest,
    runtimeBundleDigest: release.runtimeBundleDigest,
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
function assertPlanMatchesRelease(release, plan) {
  const expectedContract = release.identity === void 0 ? "1" : release.identity.environmentIndependent === true ? "3" : "2";
  const storedContract = plan.planContractVersion ?? "1";
  if (expectedContract !== storedContract) {
    throw new PlanError(
      "PLAN_DIGEST_MISMATCH",
      `plan contract v${storedContract} does not match release identity v${expectedContract}`
    );
  }
  const expected = resolveExecutionPlan(release);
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
export {
  PlanError,
  RunError,
  RunLedger,
  assertPlanMatchesRelease,
  resolveExecutionPlan,
  transition,
  validateSnapshot
};
//# sourceMappingURL=index.js.map
