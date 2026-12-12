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

// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
var AUDIT_GENESIS = createHash("sha256").update("knowledge-audit-genesis-v12").digest("hex");

// src/snapshot-readonly.ts
import { DatabaseSync as DatabaseSync2 } from "node:sqlite";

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

// src/service.ts
var PROJECTION_LEARNING_SIGNAL = Object.freeze({
  "run.failed": "run.failed",
  "run.succeeded": "run.succeeded",
  "qc.completed": "qc.completed",
  "business.clarified": "business.clarified"
});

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
  // H03-04 审核面：验收是操作者命令，走服务凭据（控制面代操作者调用）。
  "/review/candidates",
  "/review/candidates/accept",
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
  reviewCandidates(principal, context, options = {}) {
    return Promise.resolve(this.service.reviewCandidates(principal, context, options));
  }
  acceptReviewCandidate(principal, context, input) {
    return Promise.resolve(this.service.acceptReviewCandidate(principal, context, input.candidateId, input.expectedRevision));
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
  /** 控制面只读供数：同进程直接转发 service 只读方法（租户按调用方主体收窄）。 */
  runCitationFacts(runId) {
    return Promise.resolve(this.service.runCitationFacts(runId));
  }
  coverageFacts(principal, filter = {}) {
    return Promise.resolve(this.service.coverageFacts(principal, filter));
  }
  projectProfile(projectId) {
    return Promise.resolve(this.service.projectProfile(projectId));
  }
  /** 验证镜头读取转发：同进程直接转发 service（KNW-10；查看者名册由服务端装配裁决）。 */
  readCandidate(principal, input) {
    return Promise.resolve(this.service.readCandidate(principal, input));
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
   *  引用/档案两个方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
  runCitationFacts(runId) {
    return this.call("/citations", {
      principal: { actorId: "service:platform-control", kind: "service" },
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
  /** 验证镜头读取转发：POST /lens/read——operator 主体放转发头，请求体只带 knowledgeId
   *  与可选 revision；路由闸与查看者名册由服务端裁决，非 2xx 错误码原样带出。 */
  readCandidate(principal, input) {
    return this.call("/lens/read", {
      principal,
      body: { knowledgeId: input.knowledgeId, ...input.revision !== void 0 ? { revision: input.revision } : {} }
    });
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
      if (principal.kind !== void 0) headers["x-dsh-kind"] = principal.kind;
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
  reviewCandidates(principal, context, options = {}) {
    return this.call("/review/candidates", {
      principal,
      body: { context, ...options }
    });
  }
  acceptReviewCandidate(principal, context, input) {
    return this.call("/review/candidates/accept", {
      principal,
      body: { context, ...input }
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
  InProcessKnowledgeAccess
};
//# sourceMappingURL=access.js.map
