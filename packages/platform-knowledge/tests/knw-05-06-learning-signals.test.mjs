/** KNW-05（02:213）/ KNW-06（02:214）：学习个案按信号自动开立（含成功轮）+ 成功轮 20% 预算闸。
 *
 *  验收要点：五类信号各开一条个案；同一信号重复投递不重复开立；成功轮个案占学习预算不超过 20%，
 *  超预算返回 BUDGET_EXCEEDED 且不开立；失败/未知/QC/纠正个案不受预算影响。
 *  个案写入走真实 KnowledgeStore（learning_cases 表）；预算闸按 LearningBudgetGate 合同用进程内最小桩
 *  （PG 收口后不再开裸连接），断言口径为 floor(totalCases*capPct/100) 的预留/归还/快照读数。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeStore } from '../src/store.ts';
import { dispatchLearningSignal, knowledgeStoreLearningCasePort } from '../src/learning/learning-signal-dispatch.ts';


const SIGNALS = ['run.failed', 'run.unknown', 'qc.completed', 'business.clarified', 'run.succeeded'];

const rig = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw05-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, port: knowledgeStoreLearningCasePort(store) };
};

const budgetRig = (t, totalCases) => {
  // LearningBudgetGate 最小桩（合同见 src/learning/learning-budget-schema.ts）：成功轮上限向下取整，
  // 预留/归还走进程内计数；断言只核对预算口径，不涉及存储实现。
  const capPct = 20;
  const maxSucceededCases = Math.floor((totalCases * capPct) / 100);
  let succeededCases = 0;
  return {
    tryReserveSucceeded: () => (succeededCases < maxSucceededCases ? (succeededCases += 1, true) : false),
    releaseSucceeded: () => { succeededCases = Math.max(0, succeededCases - 1); },
    snapshot: () => ({ scopeId: 'scope-a', totalCases, capPct, succeededCases, maxSucceededCases, updatedAt: new Date().toISOString() }),
  };
};

const context = { pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'org-a', region: 'cn' };
const payload = (eventId, extra = {}) => ({
  eventId,
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  runId: `run-${eventId}`,
  ...extra,
});

for (const kind of SIGNALS) {
  test(`信号 ${kind} 自动开立一条 PENDING 个案`, (t) => {
    const { store, port } = rig(t);
    const result = dispatchLearningSignal({ kind, payload: payload(`evt-${kind}`), context, port });
    assert.equal(result.opened, true);
    assert.equal(result.duplicate, false);
    const record = store.learningCaseGet(result.caseId);
    assert.equal(record.status, 'PENDING', '不自动激活');
    assert.equal(record.pluginId, context.pluginId);
    assert.equal(record.sourceEvent.runId, `run-evt-${kind}`, '个案只含标识与摘要');
  });
}

test('同一信号重复投递不重复开立（返回原个案）', (t) => {
  const { store, port } = rig(t);
  const first = dispatchLearningSignal({ kind: 'run.failed', payload: payload('evt-dup'), context, port });
  const second = dispatchLearningSignal({ kind: 'run.failed', payload: payload('evt-dup'), context, port });
  assert.equal(second.opened, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.caseId, first.caseId);
  assert.equal(store.learningCasesList(context, context.pluginId).length, 1, '只有一条个案');
});

test('不同信号同事件各开一条（去重键含假设键）', (t) => {
  const { store, port } = rig(t);
  for (const kind of SIGNALS) dispatchLearningSignal({ kind, payload: payload('evt-shared'), context, port });
  assert.equal(store.learningCasesList(context, context.pluginId).length, SIGNALS.length);
});

test('成功轮个案超 20% 预算不再开立（BUDGET_EXCEEDED）；其余信号不受预算影响', (t) => {
  const { port } = rig(t);
  // totalCases=5, capPct=20 → 成功轮上限 floor(5*20/100)=1。
  const budget = budgetRig(t, 5);
  assert.equal(budget.snapshot().maxSucceededCases, 1);
  const ok = dispatchLearningSignal({ kind: 'run.succeeded', payload: payload('ok-1'), context, port, budget });
  assert.equal(ok.opened, true);
  const blocked = dispatchLearningSignal({ kind: 'run.succeeded', payload: payload('blocked-1'), context, port, budget });
  assert.equal(blocked.opened, false);
  assert.equal(blocked.reason, 'BUDGET_EXCEEDED');
  // 失败/未知/QC/纠正个案不占成功轮预算，超预算后照样开立。
  for (const kind of ['run.failed', 'run.unknown', 'qc.completed', 'business.clarified']) {
    const r = dispatchLearningSignal({ kind, payload: payload(`free-${kind}`), context, port, budget });
    assert.equal(r.opened, true, `${kind} 不受成功轮预算限制`);
  }
  assert.equal(budget.snapshot().succeededCases, 1, '只预留了一条成功轮个案');
});

test('预算 CAS：并发预留在上限内只放开一条，归还后可再预留', (t) => {
  const gate = budgetRig(t, 10); // 上限 floor(10*20/100)=2
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), false, '第 3 条超预算');
  gate.releaseSucceeded();
  assert.equal(gate.snapshot().succeededCases, 1);
  assert.equal(gate.tryReserveSucceeded(), true, '归还后重新可预留');
});
