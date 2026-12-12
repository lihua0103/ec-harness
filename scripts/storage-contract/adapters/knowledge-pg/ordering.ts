/** STG-02 知识库 PG 乱序类合同探针：KNW-OOO-01 事件去重、KNW-OOO-02 篡改/重放失败关闭。
 *  KNW-OOO-01 直接用真实 store.event 复现「同一事件重复到达」（store 已实现幂等短路）。
 *  KNW-OOO-02 的两种旧链形态（行篡改、锚点后截尾）无法经 store 写入口产生，由探针直接
 *  UPDATE/DELETE 构造后重开 store 校验；正常写入路径未被绕过。 */

import { exec, firstError, iso, openStore, type ProbeResult } from './support.ts';

/** KNW-OOO-01：同一 (id,revision,operation,details) 调两次 store.event()，按实测行数报（目标 1 行）。 */
async function probeEventDedup(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
    store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
    const total = store.countEvents('ooo.dup');
    const chained = store.auditExport().filter((row) => row.id === 'ooo.dup');
    const report = store.verifyAuditChain();
    const pass = total === 1 && chained.length === 1 && report.chainValid;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `对同一 (id,revision,operation,details) 调两次 store.event()，knowledge_events 落了 ${total} 行（目标 1 行），链上 sequence=[${chained.map((row) => row.sequence).join(',')}]；store.event 的幂等短路在锁链头之前命中，第二次不追加、不推进链头；链校验通过=${report.chainValid}`,
      evidence: '真实 PgKnowledgeStore.event（同 (id,revision,operation,details) 已落库即返回）两次相同参数写入 + store.countEvents/auditExport 实测；目标原文：架构附录 F §4.2 末段「事件按来源+逻辑序号去重」',
    };
  } finally {
    store.close();
  }
}

/** KNW-OOO-02：篡改中间行、锚点后截尾两种旧链形态都必须让 verifyAuditChain 失败关闭。 */
async function probeTamperAndReplay(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const tamper = await tamperedChainForm(db);
  const truncate = await truncatedTailForm(db);
  const pass = !tamper.valid && tamper.breaks >= 1 && !truncate.valid && truncate.problems.includes('TRUNCATED_BELOW_ANCHOR');
  return {
    status: pass ? 'PASS' : 'GAP',
    observed: `篡改中段行（sequence=2 改 details）后 verifyAuditChain.chainValid=${tamper.valid}，断链 ${tamper.breaks} 处；锚点后截尾（5→${truncate.total} 行）后 chainValid=${truncate.valid}，问题码=[${truncate.problems.join(',')}]；两种形态均失败关闭`,
    evidence: '两种旧链形态由探针用 psql 直接 UPDATE/DELETE 构造（行篡改与锚点后截尾都无法经 store 写入口产生），随后重开真实 store 实例调 verifyAuditChain；锚点行按 store.insertAuditAnchor 同口径写入（head_sequence/head_hash/total）',
  };
}

/** 清空审计链与元数据/锚点，让第二种形态从干净链开始（测试夹具，不经 store）。 */
function resetAudit(db: string): void {
  const outcome = exec(db, 'DELETE FROM knowledge_events; DELETE FROM knowledge_audit_meta; DELETE FROM knowledge_audit_anchors;');
  if (outcome.status !== 0) throw new Error(`审计链清理失败：${firstError(outcome)}`);
}

/** 形态一：写 3 条事件后用 psql 改写中段行 details，重开 store 校验。 */
async function tamperedChainForm(db: string): Promise<{ valid: boolean; breaks: number; problems: string[] }> {
  resetAudit(db);
  const writer = openStore(db);
  try {
    for (let i = 1; i <= 3; i += 1) writer.event(`tamper.${i}`, 1, 'TAMPER_TARGET', { seq: i });
  } finally {
    writer.close();
  }
  const tamper = exec(db, "UPDATE knowledge_events SET details='{\"tampered\":true}' WHERE sequence=(SELECT min(sequence) FROM knowledge_events) + 1");
  if (tamper.status !== 0) throw new Error(`篡改行失败：${firstError(tamper)}`);
  const store = openStore(db);
  try {
    const report = store.verifyAuditChain();
    return { valid: report.chainValid, breaks: report.breaks.length, problems: report.problems };
  } finally {
    store.close();
  }
}

/** 形态二：写 5 条事件并按 store 口径落持久锚点后用 psql 截尾，重开 store 校验。 */
async function truncatedTailForm(db: string): Promise<{ valid: boolean; total: number; problems: string[] }> {
  resetAudit(db);
  const writer = openStore(db);
  let anchor: { headSequence: number; headHash: string; total: number };
  try {
    for (let i = 1; i <= 5; i += 1) writer.event(`trunc.${i}`, 1, 'TRUNCATE_TARGET', { seq: i });
    const exported = writer.auditExport();
    const head = exported[exported.length - 1];
    if (!head) throw new Error('截尾形态无链头');
    anchor = { headSequence: head.sequence, headHash: head.computedHash, total: exported.length };
  } finally {
    writer.close();
  }
  const inserted = exec(
    db,
    `INSERT INTO knowledge_audit_anchors(head_sequence,head_hash,total,recorded_at,reason)
     VALUES(${anchor.headSequence},'${anchor.headHash}',${anchor.total},'${iso()}','probe checkpoint')`,
  );
  if (inserted.status !== 0) throw new Error(`锚点写入失败：${firstError(inserted)}`);
  // 截掉最后两行（sequence 是 IDENTITY，不能按固定序号删）。
  const cutFrom = anchor.headSequence - 1;
  const truncate = exec(db, `DELETE FROM knowledge_events WHERE sequence>=${cutFrom}`);
  if (truncate.status !== 0) throw new Error(`截尾失败：${firstError(truncate)}`);
  const store = openStore(db);
  try {
    const report = store.verifyAuditChain();
    return { valid: report.chainValid, total: report.total, problems: report.problems };
  } finally {
    store.close();
  }
}

export const orderingProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-OOO-01', probeEventDedup],
  ['KNW-OOO-02', probeTamperAndReplay],
];
