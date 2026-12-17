// src/errors.ts
var IdentityError = class extends Error {
  constructor(code, detail) {
    super(detail ? code + ": " + detail : code);
    this.code = code;
    this.name = "IdentityError";
  }
  code;
};

// src/assertion.ts
import { createPublicKey, verify as verifySignature } from "node:crypto";
var IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
var BASE64URL = /^[A-Za-z0-9_-]{16,4096}$/;
var ROLES_MAX = 50;
var MAX_TOLERANCE_MS = 5 * 60 * 1e3;
var DEFAULT_MAX_LIFETIME_MS = 24 * 60 * 60 * 1e3;
var ALLOWED_FIELDS = /* @__PURE__ */ new Set([
  "version",
  "issuer",
  "audience",
  "subject",
  "orgId",
  "keyId",
  "assertionId",
  "issuedAt",
  "expiresAt",
  "roles",
  "signature"
]);
var identifier = (value, field) => {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new IdentityError("IDENTITY_ASSERTION_INVALID", field);
  }
  return value;
};
var instant = (value, field) => {
  if (typeof value !== "string") throw new IdentityError("IDENTITY_ASSERTION_INVALID", field);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new IdentityError("IDENTITY_ASSERTION_INVALID", field);
  return parsed;
};
function signedAssertionPayload(assertion) {
  const payload = {
    version: assertion.version,
    issuer: assertion.issuer,
    audience: assertion.audience,
    subject: assertion.subject,
    orgId: assertion.orgId,
    keyId: assertion.keyId,
    assertionId: assertion.assertionId,
    // Timestamps are canonicalised so `…:00Z` and `….000Z` sign and verify as the same claim.
    issuedAt: new Date(Date.parse(assertion.issuedAt)).toISOString(),
    expiresAt: new Date(Date.parse(assertion.expiresAt)).toISOString()
  };
  if (assertion.roles !== void 0) payload.roles = [...assertion.roles].sort();
  return canonical(payload);
}
function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  throw new IdentityError("IDENTITY_ASSERTION_INVALID", "non-json value");
}
function parseAssertion(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new IdentityError("IDENTITY_ASSERTION_INVALID");
  }
  const record = value;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) throw new IdentityError("IDENTITY_ASSERTION_INVALID", key);
  }
  if (record.version !== 1) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "version");
  const issuer = identifier(record.issuer, "issuer");
  const audience = identifier(record.audience, "audience");
  const subject = identifier(record.subject, "subject");
  const orgId = identifier(record.orgId, "orgId");
  const keyId = identifier(record.keyId, "keyId");
  const assertionId = identifier(record.assertionId, "assertionId");
  const issuedAt = instant(record.issuedAt, "issuedAt");
  const expiresAt = instant(record.expiresAt, "expiresAt");
  if (expiresAt <= issuedAt) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "expiresAt<=issuedAt");
  let roles;
  if (record.roles !== void 0) {
    if (!Array.isArray(record.roles) || record.roles.length === 0 || record.roles.length > ROLES_MAX) {
      throw new IdentityError("IDENTITY_ASSERTION_INVALID", "roles");
    }
    const seen = /* @__PURE__ */ new Set();
    roles = record.roles.map((role) => identifier(role, "roles"));
    for (const role of roles) {
      if (seen.has(role)) throw new IdentityError("IDENTITY_ASSERTION_INVALID", `roles:${role}`);
      seen.add(role);
    }
    roles.sort();
  }
  if (typeof record.signature !== "string" || !BASE64URL.test(record.signature)) {
    throw new IdentityError("IDENTITY_ASSERTION_INVALID", "signature");
  }
  return {
    version: 1,
    issuer,
    audience,
    subject,
    orgId,
    keyId,
    assertionId,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    ...roles !== void 0 ? { roles } : {},
    signature: record.signature
  };
}
var InMemoryReplayGuard = class {
  constructor(capacity = 1e5) {
    this.capacity = capacity;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new IdentityError("IDENTITY_REPLAY_CAPACITY");
  }
  capacity;
  seen = /* @__PURE__ */ new Map();
  claim(assertionId, expiresAt) {
    if (this.seen.has(assertionId)) return false;
    if (this.seen.size >= this.capacity) {
      this.prune(Date.now());
      if (this.seen.size >= this.capacity) throw new IdentityError("IDENTITY_REPLAY_CAPACITY");
    }
    this.seen.set(assertionId, expiresAt);
    return true;
  }
  prune(now) {
    for (const [id, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(id);
    }
  }
};
function publicKeyOf(value, keyId) {
  if (typeof value === "string") {
    try {
      return createPublicKey({ key: value, format: "pem" });
    } catch {
      throw new IdentityError("IDENTITY_ISSUER_KEY_INVALID", keyId);
    }
  }
  if (!value || typeof value !== "object" || value.type !== "public") {
    throw new IdentityError("IDENTITY_ISSUER_KEY_INVALID", keyId);
  }
  return value;
}
function verifySignedAssertion(assertion, options, now = Date.now()) {
  if (!options || typeof options !== "object") throw new IdentityError("IDENTITY_VERIFIER_INVALID");
  const audience = identifier(options.audience, "options.audience");
  if (!Array.isArray(options.trustedKeys) || options.trustedKeys.length === 0) {
    throw new IdentityError("IDENTITY_VERIFIER_INVALID", "trustedKeys");
  }
  if (!options.replay || typeof options.replay.claim !== "function") {
    throw new IdentityError("IDENTITY_VERIFIER_INVALID", "replay");
  }
  const tolerance = options.clockToleranceMs ?? 6e4;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > MAX_TOLERANCE_MS) {
    throw new IdentityError("IDENTITY_VERIFIER_INVALID", "clockToleranceMs");
  }
  const maxLifetime = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime <= 0) {
    throw new IdentityError("IDENTITY_VERIFIER_INVALID", "maxLifetimeMs");
  }
  const parsed = parseAssertion(assertion);
  const issuedAt = Date.parse(parsed.issuedAt);
  const expiresAt = Date.parse(parsed.expiresAt);
  if (expiresAt - issuedAt > maxLifetime) {
    throw new IdentityError("IDENTITY_ASSERTION_LIFETIME_EXCEEDED", parsed.assertionId);
  }
  if (now + tolerance < issuedAt) throw new IdentityError("IDENTITY_ASSERTION_NOT_YET_VALID", parsed.assertionId);
  if (now - tolerance >= expiresAt) throw new IdentityError("IDENTITY_ASSERTION_EXPIRED", parsed.assertionId);
  if (parsed.audience !== audience) throw new IdentityError("IDENTITY_AUDIENCE_MISMATCH", parsed.audience);
  const trusted = options.trustedKeys.find(
    (key) => key && key.issuer === parsed.issuer && key.keyId === parsed.keyId
  );
  if (!trusted) throw new IdentityError("IDENTITY_ISSUER_UNTRUSTED", `${parsed.issuer}#${parsed.keyId}`);
  const publicKey = publicKeyOf(trusted.publicKey, parsed.keyId);
  let signature;
  try {
    signature = Buffer.from(parsed.signature, "base64url");
  } catch {
    throw new IdentityError("IDENTITY_SIGNATURE_INVALID", parsed.assertionId);
  }
  if (signature.length !== 64) throw new IdentityError("IDENTITY_SIGNATURE_INVALID", parsed.assertionId);
  let valid = false;
  try {
    valid = verifySignature(null, Buffer.from(signedAssertionPayload(parsed), "utf8"), publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new IdentityError("IDENTITY_SIGNATURE_INVALID", parsed.assertionId);
  if (options.revocations === void 0 && options.noRevocationSource !== true) {
    throw new IdentityError("IDENTITY_REVOCATION_UNAVAILABLE", parsed.assertionId);
  }
  if (options.revocations !== void 0) {
    let revoked;
    try {
      revoked = options.revocations.isRevoked({
        issuer: parsed.issuer,
        assertionId: parsed.assertionId,
        subject: parsed.subject,
        orgId: parsed.orgId
      });
    } catch {
      throw new IdentityError("IDENTITY_REVOCATION_UNAVAILABLE", parsed.assertionId);
    }
    if (revoked === true) throw new IdentityError("IDENTITY_REVOKED", parsed.assertionId);
  }
  let fresh;
  try {
    fresh = options.replay.claim(parsed.assertionId, expiresAt + tolerance);
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw new IdentityError("IDENTITY_REPLAY_UNAVAILABLE", parsed.assertionId);
  }
  if (fresh !== true) throw new IdentityError("IDENTITY_REPLAYED", parsed.assertionId);
  const roles = parsed.roles === void 0 ? [] : [...parsed.roles];
  return {
    principal: {
      actorId: "user:" + parsed.subject,
      kind: "operator",
      orgId: parsed.orgId,
      ...roles.length > 0 ? { roles } : {}
    },
    issuer: parsed.issuer,
    audience: parsed.audience,
    subject: parsed.subject,
    orgId: parsed.orgId,
    keyId: parsed.keyId,
    assertionId: parsed.assertionId,
    issuedAt: parsed.issuedAt,
    expiresAt: parsed.expiresAt,
    roles
  };
}

// src/transport.ts
var DEFAULT_HEADER = "authorization";
var DEFAULT_SCHEME = "DSH-Assertion";
function headerValue(headers, name) {
  const lower = name.toLowerCase();
  let raw = headers[lower];
  if (raw === void 0) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        raw = headers[key];
        break;
      }
    }
  }
  return Array.isArray(raw) ? raw[0] : raw;
}
function envelopeOf(raw, scheme) {
  const value = raw.trim();
  const prefix = `${scheme} `;
  if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = value.slice(prefix.length).trim();
    if (rest === "") throw new IdentityError("IDENTITY_ASSERTION_INVALID", "empty envelope");
    return rest;
  }
  if (value.startsWith("{")) return value;
  throw new IdentityError("IDENTITY_ASSERTION_INVALID", "authorization scheme");
}
function assertionAuthenticator(options = {}) {
  const headerName = (options.headerName ?? DEFAULT_HEADER).toLowerCase();
  const scheme = options.scheme ?? DEFAULT_SCHEME;
  return (req) => {
    const raw = headerValue(req.headers, headerName);
    if (raw === void 0 || raw.trim() === "") {
      if (options.developmentDouble) return { ...options.developmentDouble };
      throw new IdentityError("IDENTITY_ASSERTION_MISSING");
    }
    const envelope = envelopeOf(raw, scheme);
    let parsed;
    try {
      parsed = JSON.parse(envelope);
    } catch {
      throw new IdentityError("IDENTITY_ASSERTION_INVALID", "envelope");
    }
    if (!options.verifier) {
      throw new IdentityError("IDENTITY_VERIFIER_INVALID", "verifier");
    }
    const verified = verifySignedAssertion(
      parsed,
      options.verifier,
      options.now ? options.now() : void 0
    );
    return verified.principal;
  };
}
function resolveIdentityAuthenticator(config) {
  if (config.mode === "enterprise") {
    if (config.developmentDouble) {
      throw new IdentityError("IDENTITY_DEVELOPMENT_DOUBLE_FORBIDDEN");
    }
    if (config.testAdapter) {
      throw new IdentityError("IDENTITY_TEST_ADAPTER_FORBIDDEN");
    }
    const verifier = config.verifier;
    if (!verifier) throw new IdentityError("IDENTITY_ENTERPRISE_CONFIG_INVALID", "verifier");
    const missing = [];
    if (typeof verifier.audience !== "string" || verifier.audience.length === 0) missing.push("audience");
    if (!Array.isArray(verifier.trustedKeys) || verifier.trustedKeys.length === 0) missing.push("trustedKeys");
    if (!verifier.replay || typeof verifier.replay.claim !== "function") missing.push("replay");
    if (!verifier.revocations || typeof verifier.revocations.isRevoked !== "function") missing.push("revocations");
    if (missing.length > 0) throw new IdentityError("IDENTITY_ENTERPRISE_CONFIG_INVALID", missing.join(","));
    return { authenticate: assertionAuthenticator({ verifier }), mode: "enterprise" };
  }
  if (!config.developmentDouble) {
    throw new IdentityError("IDENTITY_DEVELOPMENT_DOUBLE_REQUIRED");
  }
  return {
    authenticate: assertionAuthenticator({
      ...config.verifier ? { verifier: config.verifier } : {},
      developmentDouble: config.developmentDouble
    }),
    mode: "local-operator"
  };
}

// src/issuer.ts
import { createPublicKey as createPublicKey2, randomBytes, sign } from "node:crypto";
var DEFAULT_TTL_MS = 5 * 60 * 1e3;
function createAssertionIssuer(options) {
  const { issuer, audience, privateKey, keyId } = options;
  const now = options.now ?? Date.now;
  if (!privateKey || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new IdentityError("IDENTITY_ISSUER_KEY_INVALID", "ed25519 private key required");
  }
  if (typeof issuer !== "string" || issuer.length === 0) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "issuer");
  if (typeof audience !== "string" || audience.length === 0) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "audience");
  if (typeof keyId !== "string" || keyId.length === 0) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "keyId");
  return {
    issue(input) {
      const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
      if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "ttlMs");
      const issuedAtMs = now();
      const assertion = {
        version: 1,
        issuer,
        audience,
        subject: input.subject,
        orgId: input.orgId,
        keyId,
        assertionId: randomBytes(16).toString("hex"),
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(issuedAtMs + ttl).toISOString(),
        ...input.roles !== void 0 ? { roles: [...input.roles] } : {},
        signature: ""
      };
      assertion.signature = sign(null, Buffer.from(signedAssertionPayload(assertion), "utf8"), privateKey).toString("base64url");
      return assertion;
    },
    publicKey() {
      return { issuer, keyId, publicKey: createPublicKey2(privateKey) };
    }
  };
}

// src/revocation-source.ts
var DEFAULT_TIMEOUT_MS = 2e3;
var DEFAULT_MAX_STALE_MS = 15e3;
var isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";
function entriesOf(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.revoked)) {
    throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", "revoked list missing");
  }
  return payload.revoked.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", `revoked[${index}]`);
    const record = entry;
    if (!isNonEmptyString(record.issuer) || !isNonEmptyString(record.subject) || !isNonEmptyString(record.orgId)) {
      throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", `revoked[${index}] fields`);
    }
    if (record.assertionId !== void 0 && !isNonEmptyString(record.assertionId)) {
      throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", `revoked[${index}].assertionId`);
    }
    return {
      issuer: record.issuer,
      subject: record.subject,
      orgId: record.orgId,
      ...record.assertionId !== void 0 ? { assertionId: record.assertionId } : {}
    };
  });
}
function createHttpRevocationSource(options) {
  const base = options.url;
  if (typeof base !== "string" || base.trim() === "") {
    throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", "url");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? fetch;
  let snapshot;
  let inFlight;
  let timer;
  const doRefresh = async () => {
    let response;
    try {
      response = await doFetch(base, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", error instanceof Error ? error.message : "fetch failed");
    }
    if (response.status !== 200) throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", `status ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", "invalid json");
    }
    const entries = entriesOf(body);
    snapshot = { entries, fetchedAt: now() };
  };
  const refresh = () => {
    if (inFlight) return inFlight;
    inFlight = doRefresh().finally(() => {
      inFlight = void 0;
    });
    return inFlight;
  };
  const start = (intervalMs) => {
    stop();
    timer = setInterval(() => {
      void refresh().catch(() => void 0);
    }, intervalMs);
    timer.unref();
  };
  const stop = () => {
    if (timer !== void 0) {
      clearInterval(timer);
      timer = void 0;
    }
  };
  return {
    source: {
      isRevoked(input) {
        if (snapshot === void 0) throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", "no snapshot");
        if (now() - snapshot.fetchedAt > maxStaleMs) {
          throw new IdentityError("IDENTITY_REVOCATION_UNREACHABLE", "snapshot stale");
        }
        return snapshot.entries.some(
          (entry) => entry.issuer === input.issuer && (entry.assertionId !== void 0 ? entry.assertionId === input.assertionId : entry.subject === input.subject && entry.orgId === input.orgId)
        );
      }
    },
    refresh,
    start,
    stop
  };
}

// src/index.ts
var DIGEST = /^[a-f0-9]{64}$/;
var IDENTIFIER2 = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
function instant2(value, field) {
  if (typeof value !== "string") throw new IdentityError("IDENTITY_ASSERTION_INVALID", field);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new IdentityError("IDENTITY_ASSERTION_INVALID", field);
  return parsed;
}
function validateAssertion(assertion, now = Date.now()) {
  if (!assertion || typeof assertion !== "object") throw new IdentityError("IDENTITY_ASSERTION_INVALID");
  if (typeof assertion.subject !== "string" || !IDENTIFIER2.test(assertion.subject))
    throw new IdentityError("IDENTITY_ASSERTION_INVALID", "subject");
  if (typeof assertion.orgId !== "string" || !IDENTIFIER2.test(assertion.orgId))
    throw new IdentityError("IDENTITY_ASSERTION_INVALID", "orgId");
  if (typeof assertion.assertionDigest !== "string" || !DIGEST.test(assertion.assertionDigest))
    throw new IdentityError("IDENTITY_ASSERTION_INVALID", "assertionDigest");
  const issuedAt = instant2(assertion.issuedAt, "issuedAt");
  const expiresAt = instant2(assertion.expiresAt, "expiresAt");
  if (expiresAt <= issuedAt) throw new IdentityError("IDENTITY_ASSERTION_INVALID", "expiresAt<=issuedAt");
  if (now < issuedAt) throw new IdentityError("IDENTITY_ASSERTION_NOT_YET_VALID");
  if (now >= expiresAt) throw new IdentityError("IDENTITY_ASSERTION_EXPIRED");
}
function derivePrincipal(assertion, now = Date.now()) {
  validateAssertion(assertion, now);
  return { actorId: "user:" + assertion.subject, kind: "operator", orgId: assertion.orgId };
}
function deriveServicePrincipal(runId, orgId) {
  if (!IDENTIFIER2.test(runId)) throw new IdentityError("IDENTITY_RUN_ID_INVALID");
  if (!IDENTIFIER2.test(orgId)) throw new IdentityError("IDENTITY_ORG_INVALID");
  return { actorId: "service:run:" + runId, kind: "service", orgId };
}
var memberKey = (orgId, projectId, subject) => [orgId, projectId, subject].join("|");
var grantKey = (orgId, projectId) => [orgId, projectId].join("|");
var InMemoryAccessDirectory = class {
  members = /* @__PURE__ */ new Map();
  grants = /* @__PURE__ */ new Map();
  addMembership(projectId, membership) {
    if (!IDENTIFIER2.test(projectId)) throw new IdentityError("IDENTITY_PROJECT_INVALID");
    if (!IDENTIFIER2.test(membership.subject) || !IDENTIFIER2.test(membership.orgId))
      throw new IdentityError("IDENTITY_MEMBERSHIP_INVALID");
    if (membership.expiresAt !== void 0) instant2(membership.expiresAt, "membership.expiresAt");
    this.members.set(memberKey(membership.orgId, projectId, membership.subject), { ...membership });
  }
  revokeMembership(projectId, orgId, subject) {
    this.members.delete(memberKey(orgId, projectId, subject));
  }
  addGrant(orgId, grant) {
    if (!IDENTIFIER2.test(orgId) || !IDENTIFIER2.test(grant.projectId))
      throw new IdentityError("IDENTITY_GRANT_INVALID");
    if (!DIGEST.test(grant.grantsDigest)) throw new IdentityError("IDENTITY_GRANT_INVALID", "grantsDigest");
    instant2(grant.expiresAt, "grant.expiresAt");
    if (!Array.isArray(grant.roots) || grant.roots.length === 0)
      throw new IdentityError("IDENTITY_GRANT_INVALID", "roots");
    for (const root of grant.roots) {
      if (root.kind !== "filesystem" && root.kind !== "api" || !root.location?.trim())
        throw new IdentityError("IDENTITY_GRANT_INVALID", "root");
    }
    this.grants.set(grantKey(orgId, grant.projectId), { ...grant, roots: grant.roots.map((r) => ({ ...r })) });
  }
  revokeGrant(orgId, projectId) {
    this.grants.delete(grantKey(orgId, projectId));
  }
  /** A service principal is scoped to its run and never inherits operator project access. */
  resolve(principal, projectId, now = Date.now()) {
    if (!IDENTIFIER2.test(projectId)) throw new IdentityError("IDENTITY_PROJECT_INVALID");
    if (principal.kind !== "operator") throw new IdentityError("IDENTITY_PROJECT_DENIED", "service principal");
    const subject = principal.actorId.startsWith("user:") ? principal.actorId.slice(5) : "";
    const membership = this.members.get(memberKey(principal.orgId, projectId, subject));
    if (!membership) throw new IdentityError("IDENTITY_PROJECT_DENIED", projectId);
    if (membership.expiresAt !== void 0 && now >= instant2(membership.expiresAt, "membership.expiresAt"))
      throw new IdentityError("IDENTITY_MEMBERSHIP_EXPIRED", projectId);
    const grant = this.grants.get(grantKey(principal.orgId, projectId));
    if (!grant) throw new IdentityError("IDENTITY_GRANT_MISSING", projectId);
    if (now >= instant2(grant.expiresAt, "grant.expiresAt"))
      throw new IdentityError("IDENTITY_GRANT_EXPIRED", projectId);
    return { ...grant, roots: grant.roots.map((root) => ({ ...root })) };
  }
};
export {
  IdentityError,
  InMemoryAccessDirectory,
  InMemoryReplayGuard,
  assertionAuthenticator,
  createAssertionIssuer,
  createHttpRevocationSource,
  derivePrincipal,
  deriveServicePrincipal,
  resolveIdentityAuthenticator,
  signedAssertionPayload,
  validateAssertion,
  verifySignedAssertion
};
//# sourceMappingURL=index.js.map
