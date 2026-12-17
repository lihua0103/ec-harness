// src/schema.ts
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
}

// src/learning.ts
var boundedReference = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);
function validSemantics(semantics, topRunId) {
  if (!semantics || typeof semantics !== "object" || Array.isArray(semantics)) return false;
  const value = semantics;
  if (Object.keys(value).some((key) => key !== "note" && key !== "evidence")) return false;
  if (typeof value.note !== "string" || value.note.length > 2e3 || value.note.trim() === "") return false;
  const evidence = value.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const record = evidence;
  if (Object.keys(record).some(
    (key) => key !== "runId" && !["correctionId", "reviewId", "artifactDigest", "inputDigest"].includes(key)
  ))
    return false;
  if (!boundedReference(record.runId) || record.runId !== topRunId) return false;
  if (["correctionId", "reviewId", "artifactDigest", "inputDigest"].some(
    (key) => record[key] !== void 0 && !boundedReference(record[key])
  ))
    return false;
  return true;
}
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
  if (event.artifactDigest !== void 0 && !boundedReference(event.artifactDigest))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.payloadVersion !== void 0 && event.payloadVersion !== 2) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.semantics !== void 0 && !validSemantics(event.semantics, event.runId))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  return {
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: event.kind,
    runId: event.runId,
    ...event.inputDigest !== void 0 ? { inputDigest: String(event.inputDigest) } : {},
    ...event.artifactDigest !== void 0 ? { artifactDigest: String(event.artifactDigest) } : {},
    ...event.payloadVersion !== void 0 ? { payloadVersion: event.payloadVersion } : {},
    ...event.semantics !== void 0 ? { semantics: event.semantics } : {}
  };
}
export {
  parseLearningCaseSourceEvent
};
//# sourceMappingURL=learning.js.map
