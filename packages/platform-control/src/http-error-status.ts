/** 本模块只服务于「带 code 的非控制面错误」：runtime 包的专用错误类带字符串 code 属性，
 *  与控制面 PlatformError 不是同一个类。控制面 PlatformError 与 runtime 的 RunError
 *  在 http.ts 里先按 instanceof 判定，不走这里。 */

const TYPED_CODE_PATTERN = /^[A-Z][A-Z0-9_]{3,80}$/;

/** 例外表：后缀规则覆盖不到语义的整码特判。 */
const TYPED_CODE_EXCEPTION_STATUS: Readonly<Record<string, number>> = {
  DECISION_ACTOR_NOT_ROUTED: 403,
  REVIEWER_NOT_INDEPENDENT: 403,
  TOOL_NOT_IN_ROLE_SURFACE: 403,
  REPAIR_SCOPE_VIOLATION: 403,
  // ADR-0014 §5：治理拒绝是权限不足（403），后缀规则会把它误判成冲突（409）。
  SESSION_SUBJECT_REVOKED: 403,
  // ROL-08：未核验角色卡不得进生产队形（403）；ORC-12：计划须重出（422）。
  ROLE_CARD_UNVERIFIED: 403,
  ORCHESTRATION_PLAN_REPAIR_REQUIRED: 422,
  BUDGET_EXHAUSTED: 429,
  EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER: 409,
  INPUT_CHANGE_EVENT_DUPLICATE: 409,
  STALE_ATTEMPT_SUBMISSION: 409,
  REPAIR_NO_FINDINGS: 409,
  REPAIR_RUN_ID_COLLISION: 409,
  REVIEW_RUN_ID_COLLISION: 409,
  RETRY_INPUT_MISSING_HANDOFF: 400,
  // 以下两条是 runtime 专有码，不命中任何后缀规则，语义上是请求体非法（400）。
  PLAN_NON_JSON_VALUE: 400,
  ROLE_CREDENTIAL_TTL_TOO_LONG: 400,
  // 部署文件读不到是部署不可用（503），与 _UNAVAILABLE$ 同口径；后缀规则把它误判成冲突。
  RELAY_DIRECTORY_UNREADABLE: 503,
  // 阶段证据与已留痕证据不同是幂等冲突（同一阶段被换了证据），不是请求体非法。
  HANDOFF_STAGE_EVIDENCE_MISMATCH: 409,
  // 解除全局停止缺少第二人确认是权限不足（403），后缀规则会把它误判成请求体非法。
  GLOBAL_STOP_RELEASE_UNCONFIRMED: 403,
  // 决定包文档解不出或状态域越界是库侧数据坏了（500），不是请求体非法。
  DECISION_PACKAGE_DOCUMENT_INVALID: 500,
  // 等待人工裁决的三条：都不是请求体非法，也不是服务故障，而是与当前状态冲突（409）。
  DECISION_PACKAGE_CHANGED: 409,
  RUN_DECISION_PENDING: 409,
  DECISION_PACKAGE_PENDING: 409,
  // 问题台账结构损坏是不可用（503），与 _UNAVAILABLE$ 同口径。
  ISSUE_LEDGER_CORRUPT: 503,
  // PLT-01：基线投影与库内事实不符是与当前状态冲突（409），后缀规则会误判成请求体非法。
  PROJECTION_MISMATCH: 409,
};

/** 后缀规则表：按序试配，命中即返回对应状态码。 */
const TYPED_CODE_SUFFIX_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/_NOT_AUTHORIZED$|_NOT_VISIBLE$|_NOT_GRANTED$|_FORBIDDEN$/, 403],
  [/_MISSING$|_EMPTY$|_INCOMPLETE$|_NOT_STRUCTURED$|_NOT_OPTION$/, 400],
  [/_STALE$/, 409],
];

/** 通用表整码特判：与 http.ts 里 PlatformError 分支的整码判定一致。 */
const TYPED_CODE_GENERIC_EXACT_STATUS: Readonly<Record<string, number>> = {
  KNOWLEDGE_LEGACY_CAPTURE_DISABLED: 410,
  KNOWLEDGE_SERVICE_UNAVAILABLE: 503,
  PREFERENCE_SERVICE_UNAVAILABLE: 503,
};

/** 通用表后缀规则：与 http.ts 里 PlatformError 分支逐条一致，按序试配。 */
const TYPED_CODE_GENERIC_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/_NOT_FOUND$|_NOT_BOUND$/, 404],
  [/_ACCESS_DENIED$|_AUTHORIZATION_DENIED$/, 403],
  [/_TOO_LARGE$/, 413],
  [/_QUOTA_/, 429],
  [/_EXISTS$|_ARCHIVED$|_TERMINAL$|_NOT_ACTIVE$|_REVISION_STALE$|_VERSION_STALE$|_CANCEL_|_ALREADY_|_CONFLICT$/, 409],
  [/_INVALID$|_UNKNOWN$|_REQUIRED$|_UNAVAILABLE$|_MISMATCH$|_OPTION_|_CHANGED$|_LEAK$/, 400],
];

/** 识别「带 code 的非控制面错误」：Error 实例且 code 为形如 ALLCAPS 的字符串时返回该码，否则 null。 */
export const typedErrorCode = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code !== 'string') return null;
  return TYPED_CODE_PATTERN.test(code) ? code : null;
};

/** 按例外表 → 后缀规则 → 通用表三层映射错误码到 HTTP 状态码，都不命中时兜底 409。 */
export const typedErrorCodeStatus = (code: string): number => {
  const exceptionStatus = TYPED_CODE_EXCEPTION_STATUS[code];
  if (exceptionStatus !== undefined) return exceptionStatus;
  for (const [pattern, status] of TYPED_CODE_SUFFIX_RULES) {
    if (pattern.test(code)) return status;
  }
  const genericExactStatus = TYPED_CODE_GENERIC_EXACT_STATUS[code];
  if (genericExactStatus !== undefined) return genericExactStatus;
  for (const [pattern, status] of TYPED_CODE_GENERIC_RULES) {
    if (pattern.test(code)) return status;
  }
  return 409;
};
