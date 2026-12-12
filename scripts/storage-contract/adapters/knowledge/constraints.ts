/** STG-02 约束类合同探针：KNW-CON-01 反馈幂等键唯一、KNW-CON-02 审计链 prev_hash 唯一。
 *  KNW-CON-02 的分叉攻击由裸连接伪造（只读核对之外唯一一次裸连接写，测试代码）。 */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore, AUDIT_GENESIS } from '../../../../packages/platform-knowledge/src/store.ts';
import type { FeedbackRecord } from '../../../../packages/platform-knowledge/src/feedback.ts';
import { errText, iso, numeric, readOnlyDb, runProbe, type ProbeResult } from './support.ts';

/** KNW-CON-01：同一幂等键两次 feedbackInsert → 第二次 duplicate，库里一行。 */
async function probeFeedbackUnique(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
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
    const probe = readOnlyDb(dbPath);
    let rows: number;
    try {
      rows = numeric(probe, 'SELECT COUNT(*) FROM knowledge_feedback');
    } finally {
      probe.close();
    }
    const pass = first.duplicate === false && second.duplicate === true && rows === 1;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一幂等键两次 feedbackInsert：第一次 duplicate=${first.duplicate}，第二次 duplicate=${second.duplicate}（返回原行 feedbackId=${second.record.feedbackId}），knowledge_feedback 行数=${rows}（kfb_idempotency 唯一索引生效）`,
      evidence: 'store.feedbackInsert 两次写入 + 只读连接数 knowledge_feedback 行数',
    };
  } finally {
    store.close();
  }
}

/** KNW-CON-02：prev_hash 唯一索引存在；正常追加严格承接；基于旧链头的分叉写入被唯一索引拒绝，链不受损。 */
async function probeAuditNoFork(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    for (let i = 1; i <= 3; i += 1) store.event(`fork.probe.${i}`, 1, 'FORK_TARGET', { seq: i });
    const rows = store.auditExport();
    const genesisOk = rows[0]?.prevHash === AUDIT_GENESIS;
    const chained =
      rows.length === 3 && rows[1].prevHash === rows[0].computedHash && rows[2].prevHash === rows[1].computedHash;
    const reused = rows.length - new Set(rows.map((row) => row.prevHash)).size;
    // 分叉攻击由裸连接伪造（本条合同在只读核对之外的唯一裸连接写例外，测试代码）：
    // 伪造行的 prev_hash 指向旧链头 H2（第 2 条的计算 hash，已被第 3 条占用），其余字段照抄真实事件行、换 id。
    const staleHead = rows[1]?.computedHash ?? '';
    let forkError = '';
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare(
          'INSERT INTO knowledge_events(id,org_id,revision,sequence,operation,details,created_at,prev_hash) VALUES(?,?,?,(SELECT coalesce(max(sequence),0)+1 FROM knowledge_events),?,?,?,?)',
        )
        .run('fork.forged', 'default', 1, 'FORGED', '{"forged":true}', iso(), staleHead);
    } catch (error) {
      forkError = errText(error);
    } finally {
      raw.close();
    }
    const report = store.verifyAuditChain();
    const probe = readOnlyDb(dbPath);
    let indexPresent: number;
    try {
      indexPresent = numeric(probe, "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='knowledge_events_prev_hash'");
    } finally {
      probe.close();
    }
    const forkRejected = /UNIQUE/i.test(forkError);
    const pass = indexPresent === 1 && genesisOk && chained && reused === 0 && forkRejected && report.chainValid && report.total === 3;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `唯一索引 knowledge_events_prev_hash ${indexPresent === 1 ? '存在' : '缺失'}；3 条事件首条 prev_hash=GENESIS、逐条承接计算 hash、prev_hash 复用=${reused}；裸连接插入 prev_hash=旧链头 H2 的伪造分叉行${forkRejected ? '被拒' : '未被拒绝'}（错误：${forkError || '无'}）；伪造尝试后链长=${report.total}（应仍为 3）、verifyAuditChain 通过=${report.chainValid}`,
      evidence: `分叉攻击由裸连接伪造（只读核对之外唯一一次裸连接写，测试代码）：INSERT prev_hash=第 2 条计算 hash、其余字段照抄真实事件行并换 id，写法参考 tests/audit-chain-hardening.test.mjs 的伪造事件行；常规核对用 store.auditExport/verifyAuditChain + 只读连接查 sqlite_schema 唯一索引`,
    };
  } finally {
    store.close();
  }
}

export async function runConstraintContracts(root: string): Promise<ProbeResult[]> {
  return [await runProbe('KNW-CON-01', root, probeFeedbackUnique), await runProbe('KNW-CON-02', root, probeAuditNoFork)];
}
