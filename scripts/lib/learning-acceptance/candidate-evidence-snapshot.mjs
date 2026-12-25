/** DEC2B3B2AX：候选证据远程查证快照内核（无库、纯内存，不触 PG、不建进程外资源）。
 *
 *  只按已获权威候选定位（knowledgeId + revision）经受信读取器做一次远程预取，取得权威候选描述
 *  （修订摘要 contentDigest、runId、域 projectId/scenarioId、精确引用集 evidenceRefs），再经受信五口
 *  同步预取每条证据；不接受调用方自报证据或裸枚举证据 ID。
 *  绑定纪律：候选 ID 不可空；读取器响应键精确（不得多键、缺键、重复 evidenceId/digest、串域）；每条
 *  证据记录与候选逐项绑定（evidenceId、runId、域、target.businessObjectId、knowledgeRef.entryId/
 *  revision/contentDigest/scope），当前知识修订亦须一致；空值、异常、thenable 一律 fail-closed 抛错。
 *  按 evidence-binder 真实签名：knowledgeRevisionGet 仅按 entryId（候选 knowledgeId），其余四口按
 *  evidenceId；预取值克隆深冻结写入本次同步回调独占的五口 Map，回调返回/抛错后 finally 关闭清空。
 *  回调必须同步；快照只承载证据，不冒充最终授权（finalAuthorization 恒为 false），不设业务阈值。
 */

/** 与 evidence-binder TRUSTED_PORT_METHODS 相同的受信五口（顺序即真实签名）。 */
export const CANDIDATE_SNAPSHOT_METHODS = Object.freeze([
  'decisionEvidenceGet', 'decisionEvidenceRetracted', 'nextRoundReceiptsFor',
  'knowledgeRevisionGet', 'evidenceReceiptLinkGet',
]);

const OPTION_KEYS = ['trustedReader', 'candidateLocator', 'trustedPort'];
const LOCATOR_KEYS = ['knowledgeId', 'revision'];
const CANDIDATE_KEYS = ['knowledgeId', 'revision', 'contentDigest', 'runId', 'projectId', 'scenarioId', 'evidenceRefs'];
const REF_KEYS = ['evidenceId', 'digest'];
const RECEIPT_KEYS = ['evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'receiptId', 'observedAt'];
const LINK_KEYS = ['evidenceId', 'receiptId'];
const SHA256 = /^[a-f0-9]{64}$/i;
/** 危险自有键（如 JSON.parse 产生的 __proto__）：赋值会改写原型或遮蔽原型链，一律拒收而非静默吞掉。 */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function fail(code) {
  throw new Error(`CANDIDATE_SNAPSHOT_${code}`);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function exactKeys(value, required) {
  if (!isPlainObject(value)) return false;
  const allowed = new Set(required);
  let keys;
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
  }
  return true;
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && value.trim() === value;
}

function isSha256(value) {
  return typeof value === 'string' && SHA256.test(value);
}

/** 克隆并深冻结（同时拒绝 getter、函数、非普通对象与循环引用），切断外部可变引用。 */
function cloneFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') fail('RESPONSE_SHAPE');
    return value;
  }
  if (seen.has(value)) fail('RESPONSE_SHAPE');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let index = 0; index < value.length; index += 1) out.push(cloneFreeze(value[index], seen));
      return Object.freeze(out);
    }
    if (!isPlainObject(value)) fail('RESPONSE_SHAPE');
    const out = {};
    let keys;
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      fail('RESPONSE_SHAPE');
    }
    for (const key of keys) {
      if (typeof key !== 'string') fail('RESPONSE_SHAPE');
      if (DANGEROUS_KEYS.has(key)) fail('RESPONSE_SHAPE');
      let descriptor;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        fail('RESPONSE_SHAPE');
      }
      if (!descriptor || !('value' in descriptor)) fail('RESPONSE_SHAPE');
      out[key] = cloneFreeze(descriptor.value, seen);
    }
    return Object.freeze(out);
  } finally {
    seen.delete(value);
  }
}

/** 预取阶段同步调用受信五口：异常、thenable（含 rejected Promise）、空值（null/undefined）一律拒。 */
function callPrefetch(port, method, arg) {
  let value;
  try {
    value = port[method](arg);
  } catch {
    fail('PORT_CALL_FAILED');
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    let then;
    try {
      then = value.then;
    } catch {
      fail('PORT_CALL_FAILED');
    }
    if (typeof then === 'function') {
      try {
        then.call(value, () => {}, () => {});
      } catch {
        // thenable 自身抛错同样按端口错误处理，不采纳异步结果
      }
      fail('PORT_THENABLE');
    }
  }
  if (value === undefined || value === null) fail('PORT_EMPTY');
  return value;
}

function parseOptions(options) {
  if (!isPlainObject(options)) fail('OPTIONS_SHAPE');
  let keys;
  try {
    keys = Reflect.ownKeys(options);
  } catch {
    fail('OPTIONS_SHAPE');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !OPTION_KEYS.includes(key)) fail('OPTIONS_KEY');
  }
  for (const key of OPTION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) fail('OPTIONS_SHAPE');
  }
  let trustedReader;
  let candidateLocator;
  let trustedPort;
  try {
    ({ trustedReader, candidateLocator, trustedPort } = options);
  } catch {
    fail('OPTIONS_SHAPE');
  }
  if (typeof trustedReader !== 'function') fail('READER_NOT_FUNCTION');
  if (!exactKeys(candidateLocator, LOCATOR_KEYS)) fail('LOCATOR_INVALID');
  if (!nonEmptyText(candidateLocator.knowledgeId)) fail('LOCATOR_INVALID');
  if (!Number.isSafeInteger(candidateLocator.revision) || candidateLocator.revision < 1) fail('LOCATOR_INVALID');
  if (!isPlainObject(trustedPort)) fail('PORT_UNAVAILABLE');
  for (const method of CANDIDATE_SNAPSHOT_METHODS) {
    let handler;
    try {
      handler = trustedPort[method];
    } catch {
      fail('PORT_UNAVAILABLE');
    }
    if (typeof handler !== 'function') fail('PORT_UNAVAILABLE');
  }
  return {
    trustedReader,
    candidateLocator: { knowledgeId: candidateLocator.knowledgeId, revision: candidateLocator.revision },
    trustedPort,
  };
}

/** 校验受信读取器响应：键精确、定位一致、引用集非空且不重复、摘要合法。 */
function bindCandidate(rawResponse, locator) {
  if (!isPlainObject(rawResponse)) fail('READER_RESPONSE_INVALID');
  const response = cloneFreeze(rawResponse);
  if (!exactKeys(response, CANDIDATE_KEYS)) fail('READER_RESPONSE_INVALID');
  if (response.knowledgeId !== locator.knowledgeId || response.revision !== locator.revision) fail('CANDIDATE_MISMATCH');
  if (!isSha256(response.contentDigest)) fail('READER_RESPONSE_INVALID');
  if (!nonEmptyText(response.runId) || !nonEmptyText(response.projectId) || !nonEmptyText(response.scenarioId)) {
    fail('READER_RESPONSE_INVALID');
  }
  if (!Array.isArray(response.evidenceRefs) || response.evidenceRefs.length === 0) fail('REFS_INVALID');
  const ids = new Set();
  const digests = new Set();
  const refs = [];
  for (const ref of response.evidenceRefs) {
    if (!exactKeys(ref, REF_KEYS)) fail('REFS_INVALID');
    if (!nonEmptyText(ref.evidenceId) || !isSha256(ref.digest)) fail('REFS_INVALID');
    const digest = ref.digest.toLowerCase();
    if (ids.has(ref.evidenceId) || digests.has(digest)) fail('REFS_DUPLICATE');
    ids.add(ref.evidenceId);
    digests.add(digest);
    refs.push({ evidenceId: ref.evidenceId, digest });
  }
  return {
    knowledgeId: response.knowledgeId,
    revision: response.revision,
    contentDigest: response.contentDigest.toLowerCase(),
    runId: response.runId,
    projectId: response.projectId,
    scenarioId: response.scenarioId,
    refs,
  };
}

function bindKnowledge(knowledge, candidate) {
  if (!isPlainObject(knowledge)) fail('KNOWLEDGE_MISMATCH');
  if (knowledge.revision !== candidate.revision) fail('KNOWLEDGE_MISMATCH');
  if (typeof knowledge.contentDigest !== 'string'
    || knowledge.contentDigest.toLowerCase() !== candidate.contentDigest) fail('KNOWLEDGE_MISMATCH');
  if (!nonEmptyText(knowledge.scope)) fail('KNOWLEDGE_MISMATCH');
  return knowledge;
}

function bindRecord(evidenceId, record, candidate, knowledge) {
  if (!isPlainObject(record) || record.evidenceId !== evidenceId) fail('RECORD_MISMATCH');
  if (record.projectId !== candidate.projectId || record.scenarioId !== candidate.scenarioId) fail('RECORD_DOMAIN_MISMATCH');
  if (record.runId !== candidate.runId) fail('RECORD_RUN_MISMATCH');
  if (!isPlainObject(record.target) || record.target.businessObjectId !== candidate.knowledgeId) fail('RECORD_MISMATCH');
  const knowledgeRef = record.knowledgeRef;
  if (!isPlainObject(knowledgeRef) || knowledgeRef.entryId !== candidate.knowledgeId) fail('RECORD_MISMATCH');
  if (knowledgeRef.revision !== candidate.revision) fail('RECORD_REVISION_MISMATCH');
  if (typeof knowledgeRef.contentDigest !== 'string'
    || knowledgeRef.contentDigest.toLowerCase() !== candidate.contentDigest) fail('RECORD_DIGEST_MISMATCH');
  if (knowledgeRef.scope !== knowledge.scope) fail('RECORD_MISMATCH');
  return record;
}

function bindReceipts(evidenceId, receipts, seenReceiptIds) {
  if (!Array.isArray(receipts)) fail('RECEIPTS_INVALID');
  for (const receipt of receipts) {
    if (!exactKeys(receipt, RECEIPT_KEYS)) fail('RECEIPTS_INVALID');
    if (receipt.evidenceId !== evidenceId) fail('RECEIPT_MISMATCH');
    if (!nonEmptyText(receipt.plannedRoundId) || !nonEmptyText(receipt.criterionId)
      || !nonEmptyText(receipt.receiptId) || typeof receipt.outcome !== 'string' || receipt.outcome.length === 0
      || typeof receipt.observedAt !== 'string' || receipt.observedAt.length === 0) fail('RECEIPTS_INVALID');
    if (seenReceiptIds.has(receipt.receiptId)) fail('RECEIPT_DUPLICATE');
    seenReceiptIds.add(receipt.receiptId);
  }
  return receipts;
}

function bindLink(evidenceId, link) {
  if (!exactKeys(link, LINK_KEYS)) fail('LINK_INVALID');
  if (link.evidenceId !== evidenceId || !nonEmptyText(link.receiptId)) fail('LINK_INVALID');
  return link;
}

function createSnapshotPort(table, state) {
  const methodFor = (method) => function snapshotPortMethod(id) {
    if (state.closed) fail('CLOSED');
    if (!nonEmptyText(id)) fail('ARG_INVALID');
    const values = table.get(method);
    if (!values || !values.has(id)) fail('NOT_PREFETCHED');
    return values.get(id);
  };
  return Object.freeze({
    decisionEvidenceGet: methodFor('decisionEvidenceGet'),
    decisionEvidenceRetracted: methodFor('decisionEvidenceRetracted'),
    nextRoundReceiptsFor: methodFor('nextRoundReceiptsFor'),
    knowledgeRevisionGet: methodFor('knowledgeRevisionGet'),
    evidenceReceiptLinkGet: methodFor('evidenceReceiptLinkGet'),
  });
}

function rejectThenableResult(result) {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return;
  let then;
  try {
    then = result.then;
  } catch {
    fail('CALLBACK_ASYNC');
  }
  if (typeof then !== 'function') return;
  try {
    then.call(result, () => {}, () => {});
  } catch {
    // thenable 自身抛错同样按异步回调拒绝，不采纳异步结果
  }
  fail('CALLBACK_ASYNC');
}

/** 以权威候选定位做一次远程预取，构建不可变快照与本次同步回调限定的受信五口 Map。
 *  回调签名：(trustedEvidencePort, snapshot) => result；回调必须同步，返回 thenable 一律拒绝。
 *  快照只承载证据，finalAuthorization 恒为 false，不冒充最终授权。 */
export async function withCandidateEvidenceSnapshot(options, callback) {
  if (typeof callback !== 'function') fail('CALLBACK_NOT_FUNCTION');
  const { trustedReader, candidateLocator, trustedPort } = parseOptions(options);

  const locator = Object.freeze({ knowledgeId: candidateLocator.knowledgeId, revision: candidateLocator.revision });
  let rawResponse;
  try {
    rawResponse = await trustedReader(locator);
  } catch {
    fail('READER_FAILED');
  }
  const candidate = bindCandidate(rawResponse, locator);

  // 按 binder 真实签名：知识仅按 entryId（候选 knowledgeId）查询，其余四口按 evidenceId 查询。
  const knowledge = bindKnowledge(
    cloneFreeze(callPrefetch(trustedPort, 'knowledgeRevisionGet', candidate.knowledgeId)),
    candidate,
  );
  const seenReceiptIds = new Set();
  const entries = [];
  for (const ref of candidate.refs) {
    const record = bindRecord(
      ref.evidenceId,
      cloneFreeze(callPrefetch(trustedPort, 'decisionEvidenceGet', ref.evidenceId)),
      candidate,
      knowledge,
    );
    const retracted = callPrefetch(trustedPort, 'decisionEvidenceRetracted', ref.evidenceId);
    if (typeof retracted !== 'boolean') fail('RETRACT_SHAPE_INVALID');
    const nextRoundReceipts = bindReceipts(
      ref.evidenceId,
      cloneFreeze(callPrefetch(trustedPort, 'nextRoundReceiptsFor', ref.evidenceId)),
      seenReceiptIds,
    );
    const receiptLink = bindLink(
      ref.evidenceId,
      cloneFreeze(callPrefetch(trustedPort, 'evidenceReceiptLinkGet', ref.evidenceId)),
    );
    entries.push({
      evidenceId: ref.evidenceId,
      digest: ref.digest,
      record,
      retracted,
      nextRoundReceipts,
      receiptLink,
    });
  }

  const snapshot = Object.freeze({
    candidate: Object.freeze({
      knowledgeId: candidate.knowledgeId,
      revision: candidate.revision,
      contentDigest: candidate.contentDigest,
      runId: candidate.runId,
      projectId: candidate.projectId,
      scenarioId: candidate.scenarioId,
      evidenceIds: Object.freeze(candidate.refs.map((ref) => ref.evidenceId)),
    }),
    evidenceRefs: Object.freeze(candidate.refs.map((ref) => Object.freeze({ evidenceId: ref.evidenceId, digest: ref.digest }))),
    entries: Object.freeze(entries.map((entry) => Object.freeze({
      evidenceId: entry.evidenceId,
      digest: entry.digest,
      record: entry.record,
      retracted: entry.retracted,
      nextRoundReceipts: entry.nextRoundReceipts,
      receiptLink: entry.receiptLink,
    }))),
    finalAuthorization: false,
  });

  const table = new Map();
  table.set('decisionEvidenceGet', new Map(entries.map((entry) => [entry.evidenceId, entry.record])));
  table.set('decisionEvidenceRetracted', new Map(entries.map((entry) => [entry.evidenceId, entry.retracted])));
  table.set('nextRoundReceiptsFor', new Map(entries.map((entry) => [entry.evidenceId, entry.nextRoundReceipts])));
  table.set('evidenceReceiptLinkGet', new Map(entries.map((entry) => [entry.evidenceId, entry.receiptLink])));
  table.set('knowledgeRevisionGet', new Map([[candidate.knowledgeId, knowledge]]));

  const state = { closed: false };
  const port = createSnapshotPort(table, state);
  try {
    const result = callback(port, snapshot);
    rejectThenableResult(result);
    return result;
  } finally {
    state.closed = true;
    table.clear();
  }
}
