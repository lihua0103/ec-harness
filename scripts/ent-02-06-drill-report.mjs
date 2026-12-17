// ENT-02/ENT-06 切换演练的纯汇总层：把权威节点 NDJSON 日志条目与库行计数折叠成观测值与 checks。
// 不连库、不起子进程——scenarios 模块取完数后调用这里；verdict 只由 checks 推导，全部为真才 PASS。
// 单元测试：packages/platform-control/tests/ent-02-06-drill-report.test.ts。

/** 判定「无双写」：备用节点接管时刻之后原权威节点没有写入任何新行（ENQUEUED），
 *  且库里该节点标签的行数等于它自己确认的 ENQUEUED 条数（没有绕过围栏的泄漏）。 */
export function deriveNoDoubleWrite(aWriteEntries, bAcquireOkAt, aEnqueuedCount, aDbRows) {
  const writtenAfterTakeover = aWriteEntries.filter(
    (entry) => entry.op === 'write' && entry.at >= bAcquireOkAt && entry.result === 'ENQUEUED',
  );
  return writtenAfterTakeover.length === 0 && aDbRows === aEnqueuedCount;
}

/** 已确认写丢失数：进程确认 ENQUEUED 的条数 − 库里该标签的行数；杀进程不应丢已确认写（同步提交）。 */
export function deriveLostWrites(aEnqueuedCount, aDbRows) {
  return aEnqueuedCount - aDbRows;
}

/** 围栏统计：恢复写循环之后的尝试数、被拒数与错误码集合（期望全部 WRITER_LEASE_LOST）。 */
export function deriveFenceStats(writeEntries) {
  const rejected = writeEntries.filter((entry) => entry.result === 'error');
  return {
    attempted: writeEntries.length,
    rejected: rejected.length,
    codes: [...new Set(rejected.map((entry) => entry.code ?? 'UNKNOWN'))],
  };
}

/** 幂等重放统计：第一遍入队 ENQUEUED 数、第二遍 DUPLICATE 数、这些键的库行数、回执两遍结果。 */
export function deriveReplayStats(replayEntries, receiptEntries, dbRowsForKeys, n) {
  const count = (pass, result) =>
    replayEntries.filter((entry) => entry.cmd === `replay:${pass}` && entry.result === result).length;
  return {
    n,
    firstPassEnqueued: count(1, 'ENQUEUED'),
    secondPassDuplicate: count(2, 'DUPLICATE'),
    dbRows: dbRowsForKeys,
    receiptFirst: receiptEntries[0]?.result === true,
    receiptSecondNew: receiptEntries[1]?.result === true,
  };
}

/** handoff 核查：最新一行 reason=owner_dead，且 epoch 恰好比接管前的租约 epoch 大 1。 */
export function deriveHandoffCheck(latestHandoff, epochBefore) {
  const ownerDead = Boolean(latestHandoff) && latestHandoff.reason === 'owner_dead';
  const epochIncrement = latestHandoff ? Number(latestHandoff.epoch) - epochBefore : null;
  return {
    latest: latestHandoff ?? null,
    epochBefore,
    ownerDead,
    epochIncrement,
    ok: ownerDead && epochIncrement === 1,
  };
}

/** verdict：所有场景 checks 全真才 PASS；checks 为空或任一为假一律 FAIL。 */
export function computeVerdict(scenarios) {
  const allChecks = scenarios.flatMap((scenario) => scenario.checks ?? []);
  return allChecks.length > 0 && allChecks.every((check) => check.ok === true) ? 'PASS' : 'FAIL';
}

/** 组装证据对象：阈值一律未批准、缺口固定四条；verdict 由 checks 推导，不由人工声明。 */
export function buildEvidence({ drill = 'ent-02-06-failover-timing', at, environment, scenarios }) {
  return {
    drill,
    evidenceLevel: 'LOCAL_REAL_PROCESSES_REAL_PG',
    at,
    environment,
    scenarios,
    thresholdsApproved: false,
    sloStatement: '阈值未获批准：以下为观测值与缺口，不构成生产 SLO 签署',
    gaps: [
      '目标环境未测，本机单宿主',
      'PG 写主实例故障未注入，无备用实例',
      '故障域失联用冻结权威进程事件循环模拟，非真实断网',
      '跨宿主网络时延未计入',
    ],
    verdict: computeVerdict(scenarios),
  };
}
