/** DEC2B3A：答辩五口同步只读适配器（受信同进程组合用，由生产根受信工厂装配）。
 *
 *  把 evidence-binder.mjs 的受信五法（TRUSTED_PORT_METHODS：decisionEvidenceGet /
 *  decisionEvidenceRetracted / nextRoundReceiptsFor / knowledgeRevisionGet / evidenceReceiptLinkGet）
 *  接到真实只读源并做双源互核：
 *  - decisionEvidenceGet：PK store.decisionEvidenceGet(evidenceId, 受信上下文) 与
 *    PC getDecision(pcScope, evidenceId) 同进程双读，共有原件字段逐一同值（explicit-decision-codec:
 *    "PC 记录 = PK DecisionEvidence v1 字段 + 作用域 + 权威 actor/role + 撤回引用"），并核 PC 原件
 *    四域与构造域逐字一致；双方皆缺返回 undefined，单侧存在/任一共有字段异值一律抛错拒（不择一采信）。
 *  - decisionEvidenceRetracted：PK store 同名查询与 PC isRetracted(pcScope, evidenceId) 双撤回严格
 *    布尔，任一源非严格布尔抛错；结果取并集（任一撤回即撤回，fail-closed 不漏撤回）。
 *  - knowledgeRevisionGet：PK trustedProjectKnowledgeReader 构造期闭包，原样透传（现查不缓存）。
 *  - evidenceReceiptLinkGet：PC getReceiptLinkByEvidence(pcScope, evidenceId) 原样透传。
 *  - nextRoundReceiptsFor：PC nextRoundAuthority.getProjectionByEvidence 六键投影 → lookupReceipt
 *    十四键权威记录，核域、对决策（target/knowledgeRef/轮次/判据）、六键一致、异 run/异源、
 *    观测时刻不早于 R1 决策、R2 号异于 R1 正式回执号；真无投影与权威失效（无记录/REVOKED）返回 []
 *    （= binder 的 NEXT_ROUND_RECEIPT_MISSING，不虚构证明）；三态 outcome 原样透传（仅 IMPROVED 由
 *    binder 放行）。投影/记录形状坏、跨域、同 run、同源、撞号一律抛错，绝不空化、绝不吞错。
 *
 *  纪律：全部只读（无写口、无缓存、无推断）；域标量只在构造期由受信工厂显式提供——pcScope 四域
 *  非空、pkTrustedRegion 允许 ''（无区），禁止推断 tenant、禁止自动填默认，缺失/不符构造即拒；
 *  提供的源方法必须是已绑定闭包或箭头函数（本适配器按普通函数调用，不回补 this）；
 *  同步契约——源方法 throw 与 thenable 原样透传（binder callTrustedPortSync 统一按端口错误拒绝，
 *  不采纳异步结果），本适配器自身不 await、不 new Promise；错误只带固定码与字段名，不泄露记录值。
 */

/** PC ExplicitDecisionScope 四域（explicit-decision-codec SCOPE_FIELDS），全部非空。 */
const SCOPE_KEYS = ['tenantId', 'projectId', 'orgId', 'regionId'];

/** 与 evidence-binder.mjs RECEIPT_REQUIRED 相同的严格六键回执。 */
const RECEIPT_KEYS = ['evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'receiptId', 'observedAt'];

/** PC nextRoundAuthorityStore 十四键权威记录（NextRoundAuthorityRecord）。 */
const AUTHORITY_KEYS = [
  'receiptId', 'evidenceId', 'projectId', 'orgId', 'regionId', 'target', 'knowledgeRef',
  'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source', 'status',
];

const TARGET_KEYS = ['objectType', 'businessObjectId', 'version', 'revision', 'sha256'];
const TARGET_OPTIONAL_KEYS = ['visitId', 'formId', 'fieldName'];
const KNOWLEDGE_REF_KEYS = ['entryId', 'revision', 'contentDigest', 'scope'];
const NEXT_ROUND_CHECK_KEYS = ['plannedRoundId', 'criterionId', 'status'];
const USAGE_EVENT_KEYS = ['kind', 'eventId', 'runId'];
const OUTCOMES = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'];
const AUTHORITY_STATUSES = ['VALID', 'REVOKED'];

/** PK DecisionEvidence（feedback/decision-evidence-v1）与 PC ExplicitDecisionRecord 的共有原件字段；
 *  PC 独有 tenantId/orgId/regionId/actorId/retractsEvidenceId 不参与同值比对（PC 域另按构造域核）。 */
const EVIDENCE_SHARED_KEYS = [
  'schemaVersion', 'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId', 'roleId',
  'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck', 'usageEvents',
  'correctionId', 'observedAt', 'sourceEventId', 'state',
];

const NESTED_SHARED_KEYS = new Set(['target', 'knowledgeRef', 'nextRoundCheck']);

function fail(code) {
  throw new Error(`TRUSTED_PORT_ADAPTER_${code}`);
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 封闭键校验：自有键（含 symbol）不多于 required+optional，且 required 全部自有（对齐 codec exactKeys）。 */
function exactKeys(value, required, optional = []) {
  if (!isObjectLike(value)) return false;
  const allowed = new Set([...required, ...optional]);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
  }
  return true;
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300
    && value.trim() === value && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}

/** 可选键按「缺省与显式 undefined 同值」比较，避免行解码的键省略差异误报。 */
function optionalEqual(a, b) {
  return (a === undefined ? undefined : a) === (b === undefined ? undefined : b);
}

function usageEventsEqual(pkValue, pcValue) {
  if (!Array.isArray(pkValue) || !Array.isArray(pcValue) || pkValue.length !== pcValue.length) return false;
  for (let index = 0; index < pkValue.length; index += 1) {
    const pkEvent = pkValue[index];
    const pcEvent = pcValue[index];
    if (!isObjectLike(pkEvent) || !isObjectLike(pcEvent)
      || !exactKeys(pkEvent, USAGE_EVENT_KEYS) || !exactKeys(pcEvent, USAGE_EVENT_KEYS)) return false;
    for (const eventKey of USAGE_EVENT_KEYS) {
      if (pkEvent[eventKey] !== pcEvent[eventKey]) return false;
    }
  }
  return true;
}

function nestedSharedEqual(key, pkValue, pcValue) {
  if (!isObjectLike(pkValue) || !isObjectLike(pcValue)) return false;
  if (key === 'target') {
    if (!exactKeys(pkValue, TARGET_KEYS, TARGET_OPTIONAL_KEYS)
      || !exactKeys(pcValue, TARGET_KEYS, TARGET_OPTIONAL_KEYS)) return false;
    for (const nestedKey of TARGET_KEYS) {
      if (pkValue[nestedKey] !== pcValue[nestedKey]) return false;
    }
    for (const nestedKey of TARGET_OPTIONAL_KEYS) {
      if (!optionalEqual(pkValue[nestedKey], pcValue[nestedKey])) return false;
    }
    return true;
  }
  const required = key === 'knowledgeRef' ? KNOWLEDGE_REF_KEYS : NEXT_ROUND_CHECK_KEYS;
  if (!exactKeys(pkValue, required) || !exactKeys(pcValue, required)) return false;
  for (const nestedKey of required) {
    if (pkValue[nestedKey] !== pcValue[nestedKey]) return false;
  }
  return true;
}

/** 构造受信五口端口：源方法与域标量全部在构造期固定，缺失/不符一律抛错拒。
 *  返回冻结对象，恰好只含受信五法（evidence-binder TRUSTED_PORT_METHODS 逐一为函数）。 */
export function createTrustedEvidencePort(config = {}) {
  const pk = config.pk;
  const pc = config.pc;
  if (!isObjectLike(pk) || !isObjectLike(pc)) fail('CONFIG_SOURCE');
  const authority = pc.nextRoundAuthority;
  if (!isObjectLike(authority)) fail('CONFIG_AUTHORITY');
  const requiredSources = [
    ['pk.decisionEvidenceGet', pk.decisionEvidenceGet],
    ['pk.decisionEvidenceRetracted', pk.decisionEvidenceRetracted],
    ['pk.knowledgeReader', pk.knowledgeReader],
    ['pc.getDecision', pc.getDecision],
    ['pc.isRetracted', pc.isRetracted],
    ['pc.getReceiptLinkByEvidence', pc.getReceiptLinkByEvidence],
    ['pc.nextRoundAuthority.getProjectionByEvidence', authority.getProjectionByEvidence],
    ['pc.nextRoundAuthority.lookupReceipt', authority.lookupReceipt],
  ];
  for (const [label, source] of requiredSources) {
    if (typeof source !== 'function') fail(`SOURCE_NOT_FUNCTION:${label}`);
  }
  const pcScope = config.pcScope;
  if (!isObjectLike(pcScope)) fail('CONFIG_SCOPE');
  for (const scopeKey of SCOPE_KEYS) {
    if (!nonEmptyText(pcScope[scopeKey])) fail(`SCOPE_INVALID:${scopeKey}`);
  }
  // pkTrustedRegion 必须显式给出（'' 合法 = 无区），不推断、不自动填默认。
  const pkTrustedRegion = config.pkTrustedRegion;
  if (typeof pkTrustedRegion !== 'string') fail('SCOPE_INVALID:pkTrustedRegion');

  const requireEvidenceId = (evidenceId) => {
    if (typeof evidenceId !== 'string' || evidenceId.length === 0) fail('EVIDENCE_ID_INVALID');
  };

  /** 双源同读 + 共有原件逐字段同值；返回 PK 面 DecisionEvidence（binder 消费口径）。 */
  function decisionEvidenceGet(evidenceId) {
    requireEvidenceId(evidenceId);
    const pkRecord = pk.decisionEvidenceGet(evidenceId, pkTrustedRegion === '' ? undefined : { trustedRegion: pkTrustedRegion });
    const pcRecord = pc.getDecision(pcScope, evidenceId);
    // 双方皆缺 = 双源一致无此件；单侧存在 = 双源分裂，一律抛错拒。
    if (pkRecord === undefined && pcRecord === undefined) return undefined;
    if (pkRecord === undefined || pcRecord === undefined) fail('SOURCE_PRESENCE_MISMATCH');
    if (!isObjectLike(pkRecord) || !isObjectLike(pcRecord)) fail('SOURCE_SHAPE_INVALID');
    if (pcRecord.tenantId !== pcScope.tenantId || pcRecord.projectId !== pcScope.projectId
      || pcRecord.orgId !== pcScope.orgId || pcRecord.regionId !== pcScope.regionId) {
      fail('PC_DOMAIN_MISMATCH');
    }
    for (const key of EVIDENCE_SHARED_KEYS) {
      const pkValue = pkRecord[key];
      const pcValue = pcRecord[key];
      if (key === 'usageEvents') {
        if (!usageEventsEqual(pkValue, pcValue)) fail('SOURCE_FIELD_MISMATCH:usageEvents');
      } else if (NESTED_SHARED_KEYS.has(key)) {
        if (!nestedSharedEqual(key, pkValue, pcValue)) fail(`SOURCE_FIELD_MISMATCH:${key}`);
      } else if (pkValue !== pcValue) {
        fail(`SOURCE_FIELD_MISMATCH:${key}`);
      }
    }
    return pkRecord;
  }

  function decisionEvidenceRetracted(evidenceId) {
    requireEvidenceId(evidenceId);
    const pkRetracted = pk.decisionEvidenceRetracted(evidenceId, pkTrustedRegion === '' ? undefined : { trustedRegion: pkTrustedRegion });
    const pcRetracted = pc.isRetracted(pcScope, evidenceId);
    // 双撤回严格布尔：任一源非布尔即端口形状错误；并集防漏撤回（fail-closed）。
    if (typeof pkRetracted !== 'boolean' || typeof pcRetracted !== 'boolean') fail('RETRACT_NOT_BOOLEAN');
    return pkRetracted || pcRetracted;
  }

  /** PK trustedProjectKnowledgeReader 构造期闭包（构造时固定域），原样透传给 binder 核当前修订。 */
  function knowledgeRevisionGet(entryId) {
    if (typeof entryId !== 'string' || entryId.length === 0) fail('ENTRY_ID_INVALID');
    return pk.knowledgeReader(entryId);
  }

  /** PC 正式回执关联记录（R1 链接），原样透传；受控失效为 undefined 由 binder 判 MISSING。 */
  function evidenceReceiptLinkGet(evidenceId) {
    requireEvidenceId(evidenceId);
    return pc.getReceiptLinkByEvidence(pcScope, evidenceId);
  }

  /** R2 次轮回执：六键投影 → 十四键权威记录全核后原样交 binder；真无投影/权威失效返回 []。 */
  function nextRoundReceiptsFor(evidenceId) {
    requireEvidenceId(evidenceId);
    const projection = authority.getProjectionByEvidence(evidenceId);
    // 真无投影 = 当前无可用次轮证明：空数组（binder → NEXT_ROUND_RECEIPT_MISSING），不虚构。
    if (projection === undefined) return [];
    if (!isObjectLike(projection) || !exactKeys(projection, RECEIPT_KEYS)) fail('PROJECTION_SHAPE_INVALID');
    const record = authority.lookupReceipt(projection.receiptId);
    // 权威记录动态核失效（非 ACTIVE/已撤回/异号等）同义为不可证明：返回 []，绝不复活。
    if (record === undefined) return [];
    if (!isObjectLike(record) || !exactKeys(record, AUTHORITY_KEYS)) fail('AUTHORITY_SHAPE_INVALID');
    if (record.status !== 'VALID') {
      if (!AUTHORITY_STATUSES.includes(record.status)) fail('AUTHORITY_STATUS_INVALID');
      return [];
    }
    if (record.projectId !== pcScope.projectId || record.orgId !== pcScope.orgId
      || record.regionId !== pcScope.regionId) {
      fail('DOMAIN_MISMATCH');
    }
    const decision = decisionEvidenceGet(evidenceId);
    if (decision === undefined) fail('DECISION_MISSING');
    if (!isObjectLike(decision.target) || !isObjectLike(decision.knowledgeRef)
      || !isObjectLike(decision.nextRoundCheck)) fail('DECISION_SHAPE_INVALID');
    if (record.evidenceId !== evidenceId || record.projectId !== decision.projectId
      || !nestedSharedEqual('target', record.target, decision.target)
      || !nestedSharedEqual('knowledgeRef', record.knowledgeRef, decision.knowledgeRef)
      || record.plannedRoundId !== decision.nextRoundCheck.plannedRoundId
      || record.criterionId !== decision.nextRoundCheck.criterionId) {
      fail('AUTHORITY_DECISION_MISMATCH');
    }
    if (projection.evidenceId !== record.evidenceId || projection.receiptId !== record.receiptId
      || projection.plannedRoundId !== record.plannedRoundId || projection.criterionId !== record.criterionId
      || projection.outcome !== record.outcome || projection.observedAt !== record.observedAt) {
      fail('PROJECTION_MISMATCH');
    }
    if (!OUTCOMES.includes(projection.outcome)) fail('OUTCOME_SHAPE_INVALID');
    // R1 签发 ≠ R2 后轮：权威 run/source 必须异于决策提交，R2 观测不早于 R1，且不得复用 R1 正式回执号。
    if (record.runId === decision.runId) fail('SAME_RUN');
    if (record.source === decision.sourceEventId) fail('SAME_SOURCE');
    const observedAt = Date.parse(record.observedAt);
    const decisionAt = Date.parse(decision.observedAt);
    if (Number.isNaN(observedAt) || Number.isNaN(decisionAt) || observedAt < decisionAt) fail('OBSERVED_ORDER_INVALID');
    const link = pc.getReceiptLinkByEvidence(pcScope, evidenceId);
    if (isObjectLike(link) && typeof link.receiptId === 'string' && link.receiptId === record.receiptId) {
      fail('R1_RECEIPT_COLLISION');
    }
    return [projection];
  }

  return Object.freeze({
    decisionEvidenceGet,
    decisionEvidenceRetracted,
    nextRoundReceiptsFor,
    knowledgeRevisionGet,
    evidenceReceiptLinkGet,
  });
}
