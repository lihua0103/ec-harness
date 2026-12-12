// src/schema.ts
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
}

// src/learning.ts
function parseLearningCaseSourceEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const event = value;
  if (typeof event.eventId !== "string" || typeof event.contributor !== "string" || typeof event.projectionVersion !== "string" || typeof event.runId !== "string" || ![
    "run.failed",
    "run.unknown",
    "program.revised",
    "qc.completed",
    "business.clarified",
    "run.succeeded",
    "decision.approved",
    "revision.manual_edited",
    "review.commented"
  ].includes(String(event.kind)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  identifier(event.eventId);
  identifier(event.contributor);
  identifier(event.projectionVersion);
  if (event.runId.length > 160) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(String(event.inputDigest)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  return {
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: event.kind,
    runId: event.runId,
    ...event.inputDigest !== void 0 ? { inputDigest: String(event.inputDigest) } : {}
  };
}
export {
  parseLearningCaseSourceEvent
};
//# sourceMappingURL=learning.js.map
