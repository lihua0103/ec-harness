// src/schema.ts
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
}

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
  const text = value.normalize("NFKC");
  if (schema.valueType === "enum") {
    if (!schema.allowed?.includes(text)) throw new Error("PREFERENCE_VALUE_INVALID");
    return text;
  }
  if (!LOCALE_PATTERN.test(text) || text.length > 16) throw new Error("PREFERENCE_VALUE_INVALID");
  return text;
}
function validPreferenceOwner(owner) {
  identifier(owner);
  return owner;
}
export {
  PREFERENCE_KEYS,
  preferenceSchema,
  validPreferenceOwner,
  validatePreferenceValue
};
//# sourceMappingURL=preferences.js.map
