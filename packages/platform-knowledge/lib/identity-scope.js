// src/schema.ts
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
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
var deny = (code) => {
  throw new KnowledgeScopeError(code);
};
function validateScopeDeclaration(declaration) {
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  const allowed = /* @__PURE__ */ new Set(["pluginId", "orgId", "region", "projectIds", "allProjects", "locale", "corpusDocPrefixes"]);
  for (const key of Object.keys(declaration)) if (!allowed.has(key)) deny(`KNOWLEDGE_SCOPE_DECLARATION_INVALID:${key}`);
  identifier(declaration.pluginId);
  if (declaration.orgId !== void 0) identifier(declaration.orgId);
  if (declaration.region !== void 0) identifier(declaration.region);
  if (declaration.locale !== void 0 && !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(declaration.locale))
    deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  if (declaration.projectIds !== void 0) {
    if (!Array.isArray(declaration.projectIds)) deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    for (const project of declaration.projectIds) identifier(project);
  }
  if (declaration.projectIds !== void 0 && declaration.allProjects === true)
    deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  if (declaration.corpusDocPrefixes !== void 0) {
    if (!Array.isArray(declaration.corpusDocPrefixes)) deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    for (const prefix of declaration.corpusDocPrefixes) {
      if (typeof prefix !== "string" || !prefix.trim() || prefix.length > 256) deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
      if (prefix.startsWith("/") || /^[A-Za-z]:[\\/]/.test(prefix)) deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
      if (prefix.split(/[\\/]/).filter((segment) => segment !== "").some((segment) => segment === ".." || segment === "."))
        deny("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    }
  }
}

// src/identity-scope.ts
function fail(code) {
  throw new Error(code);
}
function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function parseIdentityScopeConfig(value) {
  if (!isObject(value)) fail("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
  for (const key of Object.keys(value)) {
    if (key !== "schemaVersion" && key !== "bindings") fail(`KNOWLEDGE_IDENTITY_CONFIG_INVALID:${key}`);
  }
  if (value.schemaVersion !== 1) fail("KNOWLEDGE_IDENTITY_CONFIG_UNSUPPORTED");
  const bindingsRaw = value.bindings;
  if (!Array.isArray(bindingsRaw) || !bindingsRaw.length || bindingsRaw.length > 256)
    fail("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
  const seen = /* @__PURE__ */ new Set();
  const bindings = [];
  for (const raw of bindingsRaw) {
    if (!isObject(raw)) fail("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    for (const key of Object.keys(raw)) {
      if (!["pluginId", "projectIds", "allProjects", "orgId", "region", "locale", "corpusDocPrefixes"].includes(key))
        fail(`KNOWLEDGE_IDENTITY_CONFIG_INVALID:${key}`);
    }
    identifier(raw.pluginId);
    if (seen.has(raw.pluginId)) fail("KNOWLEDGE_IDENTITY_CONFIG_DUPLICATE_PLUGIN");
    seen.add(raw.pluginId);
    if (raw.projectIds !== void 0 && raw.allProjects !== void 0) fail("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.projectIds !== void 0 && (!Array.isArray(raw.projectIds) || !raw.projectIds.length))
      fail("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.projectIds !== void 0) for (const project of raw.projectIds) identifier(project);
    if (raw.allProjects !== void 0 && raw.allProjects !== true) fail("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.orgId !== void 0) identifier(raw.orgId);
    if (raw.region !== void 0) identifier(raw.region);
    if (raw.locale !== void 0 && !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(raw.locale))
      fail("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
    if (raw.corpusDocPrefixes !== void 0 && (!Array.isArray(raw.corpusDocPrefixes) || raw.corpusDocPrefixes.some((p) => typeof p !== "string")))
      fail("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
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
  if (binding === void 0) fail("KNOWLEDGE_PLUGIN_NOT_BOUND");
  if (principal.pluginIds && !principal.pluginIds.includes(pluginId)) fail("KNOWLEDGE_PLUGIN_NOT_AUTHORIZED");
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
export {
  deriveScope,
  parseIdentityScopeConfig
};
//# sourceMappingURL=identity-scope.js.map
