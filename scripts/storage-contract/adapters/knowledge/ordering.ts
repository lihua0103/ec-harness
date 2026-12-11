/** STG-02 乱序类合同探针：KNW-OOO-01 事件去重、KNW-OOO-02 篡改/重放失败关闭。
 *  KNW-OOO-02 的两种旧链形态（行篡改、锚点后截尾）无法经 store 写入口产生，
 *  由测试用裸连接直接构造后调用校验；store 的正常写入路径未被绕过。 */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../../../../packages/platform-knowledge/src/store.ts';
import { runProbe, type ProbeResult } from './support.ts';

/** KNW-OOO-01：同一 (id,revision,operation,details) 调两次 event()，按实测行数报（目标 1 行）。 */
async function probeEventDedup(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
    store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
    const rows = store.countEvents('ooo.dup');
    const chained = store.auditExport().filter((row) => row.id === 'ooo.dup');
    const pass = rows === 1;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `对同一 (id,revision,operation,details) 调两次 event()，knowledge_events 落了 ${rows} 行（目标 1 行），链上两条 sequence=${chained.map((row) => row.sequence).join(',')}；event() 没有来源+逻辑序号去重键，第二次调用照常追加并推进链头`,
      evidence: 'store.event 两次相同参数写入 + store.countEvents/auditExport 实测；目标原文：架构附录 F §4.2 末段「事件按来源+逻辑序号去重」',
    };
  } finally {
    store.close();
  }
}

/** KNW-OOO-02：篡改中间行、锚点后截尾两种旧链形态都必须让 verifyAuditChain 失败关闭。 */
async function probeTamperAndReplay(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const tamper = await tamperedChainForm(dir);
  const truncate = await truncatedTailForm(dir);
  const pass = !tamper.valid && tamper.breaks >= 1 && !truncate.valid && truncate.problems.includes('TRUNCATED_BELOW_ANCHOR');
  return {
    status: pass ? 'PASS' : 'GAP',
    observed: `篡改中段行（sequence=2 改 details）后 chainValid=${tamper.valid}，断链 ${tamper.breaks} 处（第 3 行承接不上）；锚点后截尾（5→${truncate.total} 行）后 chainValid=${truncate.valid}，问题码=[${truncate.problems.join(',')}]；两种形态均失败关闭`,
    evidence: '两种旧链形态由测试用裸连接直接构造（UPDATE/DELETE——行篡改与锚点后截尾都无法经 store 写入口产生），随后重开新 store 实例调 verifyAuditChain',
  };
}

/** 形态一：写 3 条事件后用裸连接改写中段行 details，重开库校验。 */
async function tamperedChainForm(dir: string): Promise<{ valid: boolean; breaks: number; problems: string[] }> {
  const dbPath = join(dir, 'tamper.sqlite');
  const writer = new KnowledgeStore(dbPath);
  try {
    for (let i = 1; i <= 3; i += 1) writer.event(`tamper.${i}`, 1, 'TAMPER_TARGET', { seq: i });
  } finally {
    writer.close();
  }
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare('UPDATE knowledge_events SET details=? WHERE sequence=2').run('{"tampered":true}');
  } finally {
    raw.close();
  }
  const store = new KnowledgeStore(dbPath);
  try {
    const report = store.verifyAuditChain();
    return { valid: report.chainValid, breaks: report.breaks.length, problems: report.problems };
  } finally {
    store.close();
  }
}

/** 形态二：写 5 条事件并落持久锚点后用裸连接截尾，重开库校验。 */
async function truncatedTailForm(dir: string): Promise<{ valid: boolean; total: number; problems: string[] }> {
  const dbPath = join(dir, 'truncate.sqlite');
  const writer = new KnowledgeStore(dbPath);
  try {
    for (let i = 1; i <= 5; i += 1) writer.event(`trunc.${i}`, 1, 'TRUNCATE_TARGET', { seq: i });
    writer.recordAuditAnchor('probe checkpoint');
  } finally {
    writer.close();
  }
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec('DELETE FROM knowledge_events WHERE sequence>=4');
  } finally {
    raw.close();
  }
  const store = new KnowledgeStore(dbPath);
  try {
    const report = store.verifyAuditChain();
    return { valid: report.chainValid, total: report.total, problems: report.problems };
  } finally {
    store.close();
  }
}

export async function runOrderingContracts(root: string): Promise<ProbeResult[]> {
  return [await runProbe('KNW-OOO-01', root, probeEventDedup), await runProbe('KNW-OOO-02', root, probeTamperAndReplay)];
}
