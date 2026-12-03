// src/snapshot-readonly.ts
import { DatabaseSync } from "node:sqlite";

// src/http.ts
var SERVICE_ROUTES = /* @__PURE__ */ new Set([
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
  "/receipt/issue",
  "/receipt/apply",
  "/receipt/outcome"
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
    return Promise.resolve(this.service.learningCaseOpen(context, input));
  }
  learningCases(principal, context, options) {
    return Promise.resolve(this.service.learningCases(context, options));
  }
  learningCaseDispose(principal, context, caseId, disposition, reason) {
    return Promise.resolve(this.service.learningCaseDispose(context, caseId, disposition, reason));
  }
  proposeFromCase(context, principal, input) {
    return Promise.resolve(
      this.service.proposeFromCase(context, principal, input)
    );
  }
  releasesList(principal, input) {
    return Promise.resolve(this.service.releasesList(principal, input));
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
  /** L01-C：同进程部署同样要落运行使用账——此前本实现缺该方法，控制面 `pushKnowledgeUsage`
   *  直接跳过，等于同进程部署永不记账（评估报告恒为 0）。服务身份由本适配器固定，
   *  不接受调用方自报 principal。 */
  recordRunUsage(input) {
    return Promise.resolve(
      this.service.recordRunKnowledgeUsage(
        { actorId: "service:platform-control", kind: "service" },
        { runId: input.runId, usages: input.usages }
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
  baseUrl;
  credentials;
  constructor(baseUrl, credentials = {}) {
    this.baseUrl = baseUrl;
    this.credentials = typeof credentials === "string" ? { token: credentials } : credentials;
  }
  async call(path, init = {}) {
    let principal = init.principal;
    let authorization;
    if (SERVICE_ROUTES.has(path)) {
      const credential = path === "/receipt/apply" ? this.credentials.validatorToken ?? this.credentials.serviceToken : this.credentials.serviceToken ?? this.credentials.validatorToken;
      if (credential !== void 0) {
        authorization = `Bearer ${credential}`;
        principal = void 0;
      } else if (this.credentials.token !== void 0) {
        authorization = `Bearer ${this.credentials.token}`;
      }
    } else if (this.credentials.token !== void 0) {
      authorization = `Bearer ${this.credentials.token}`;
    }
    const headers = { "content-type": "application/json" };
    if (authorization !== void 0) headers.authorization = authorization;
    if (principal) {
      headers["x-dsh-subject"] = principal.actorId;
      if (principal.orgId !== void 0) headers["x-dsh-org"] = principal.orgId;
      if (principal.region !== void 0) headers["x-dsh-region"] = principal.region;
    }
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(init.body ?? {})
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
    return this.call("/learning/cases/open", {
      principal,
      body: { context, ...input }
    });
  }
  learningCases(principal, context, options) {
    return this.call("/learning/cases/list", { principal, body: { context, ...options } });
  }
  learningCaseDispose(principal, context, caseId, disposition, reason) {
    return this.call("/learning/cases/dispose", {
      principal,
      body: { context, caseId, disposition, ...reason !== void 0 ? { reason } : {} }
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
};
export {
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess
};
//# sourceMappingURL=access.js.map
