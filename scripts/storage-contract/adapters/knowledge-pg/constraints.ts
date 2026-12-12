/** STG-02 知识库 PG 约束类合同探针：KNW-CON-01 反馈幂等键唯一、KNW-CON-02 审计链 prev_hash 唯一不分叉。
 *  两条合同的正常写入都走真实 PgKnowledgeStore；KNW-CON-02 的分叉攻击由裸 INSERT 伪造
 *  （store 写入口无法产生分叉，测试代码），随后用 store.verifyAuditChain 校验。 */

import { AUDIT_GENESIS } from '../../../../packages/platform-knowledge/src/store.ts';
import type { FeedbackRecord } from '../../../../packages/platform-knowledge/src/feedback.ts';
import { errText, exec, firstError, iso, openStore, rows, scalar, type ProbeResult } from './support.ts';

/** KNW-CON-01：同一幂等键两次 feedbackInsert → 第二次 duplicate，库里一行。 */
async function probeFeedbackUnique(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    const base: FeedbackRecord = {
      feedbackId: 'fb.first',
      orgId: 'acme',
      region: 'eu',
      pluginId: 'demo',
      knowledgeId: 'fb.probe',
      revision: 1,
      kind: 'CORRECTED',
      correctionCode: 'INCORRECT',
      recordedBy: 'user:probe',
      recordedAt: iso(),
    };
    const first = store.feedbackInsert(base);
    const second = store.feedbackInsert({ ...base, feedbackId: 'fb.second' });
    const total = scalar(db, 'SELECT count(*) FROM knowledge_feedback');
    const pass = first.duplicate === false && second.duplicate === true && total === 1;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一幂等键两次 store.feedbackInsert：第一次 duplicate=${first.duplicate}，第二次 duplicate=${second.duplicate}（返回原行 feedbackId=${second.record.feedbackId}），knowledge_feedback 行数=${total}`,
      evidence: '真实 PgKnowledgeStore.feedbackInsert 两次写入 + psql 只读 count；唯一索引 kfb_idempotency(org_id,region,plugin_id,knowledge_id,revision,kind,COALESCE(run_id,\'\'),recorded_by)',
    };
  } finally {
    store.close();
  }
}

/** KNW-CON-02：prev_hash 唯一索引存在；连续 event() 严格承接；基于旧链头的伪造分叉被唯一索引拒绝。 */
async function probeAuditNoFork(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    for (let i = 1; i <= 3; i += 1) store.event(`fork.probe.${i}`, 1, 'FORK_TARGET', { seq: i });
    const exported = store.auditExport();
    const genesisOk = exported[0]?.prevHash === AUDIT_GENESIS;
    const chained =
      exported.length === 3 && exported[1].prevHash === exported[0].computedHash && exported[2].prevHash === exported[1].computedHash;
    const reused = exported.length - new Set(exported.map((row) => row.prevHash)).size;
    // 分叉攻击由裸 INSERT 伪造（store.event 的链头锁与重试让正常写路径无法分叉，测试代码）：
    // 伪造行 prev_hash 指向第 2 条的计算 hash（已被第 3 条占用），其余字段照抄真实事件行、换 id。
    const staleHead = exported[1]?.computedHash ?? '';
    const fork = exec(
      db,
      `INSERT INTO knowledge_events(id,org_id,revision,sequence,operation,details,created_at,prev_hash)
       VALUES('fork.forged','default',1,(SELECT coalesce(max(sequence),0)+1 FROM knowledge_events),'FORGED','{"forged":true}','${iso()}','${staleHead}')`,
    );
    const forkRejected = fork.status !== 0 && /duplicate key|unique|重复键|唯一/i.test(fork.stderr);
    const indexPresent = scalar(db, "SELECT count(*) FROM pg_indexes WHERE schemaname=current_schema() AND indexname='knowledge_events_prev_hash'");
    const report = store.verifyAuditChain();
    const pass = indexPresent === 1 && genesisOk && chained && reused === 0 && forkRejected && report.chainValid && report.total === 3;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `唯一索引 knowledge_events_prev_hash ${indexPresent === 1 ? '存在' : '缺失'}；3 条事件首条 prev_hash=GENESIS、逐条承接计算 hash、prev_hash 复用=${reused}；裸 INSERT 伪造分叉行（prev_hash=第 2 条计算 hash）${forkRejected ? '被唯一索引拒绝' : `未被拒绝（${firstError(fork)}）`}；伪造后链长=${report.total}（应 3）、verifyAuditChain 通过=${report.chainValid}`,
      evidence: '真实 store.event 连续 3 次 + store.auditExport 逐条核对 + 裸 INSERT 伪造分叉（store 写入口无法产生的形态，测试代码）+ pg_indexes 核对唯一索引 + store.verifyAuditChain',
    };
  } finally {
    store.close();
  }
}

export const constraintProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-CON-01', probeFeedbackUnique],
  ['KNW-CON-02', probeAuditNoFork],
];
