import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyDispute, nextDisputeAction, arbitrationScope, DisputeError, DISPUTE_ROUND_LIMITS,
  buildRepairRequest, verifyUnaffected, createChangeNote, repairVerdict, RepairError, MAX_REPAIR_ROUNDS,
} from '../src/repair/index.js';
import type { DisputeFinding } from '../src/repair/index.js';

const finding = (id: string, severity: string, startLine: number, endLine = startLine): DisputeFinding =>
  ({ id, severity, location: { startLine, endLine } });

const isDisputeError = (code: string) => (error: unknown): boolean =>
  error instanceof DisputeError && error.code === code;

const isRepairError = (code: string) => (error: unknown): boolean =>
  error instanceof RepairError && error.code === code;

test('ORC-05 五级分类：severity 一一映射到裁决级别，未知级别报错', () => {
  assert.equal(classifyDispute(finding('f1', 'blocking', 1)), 'blocking');
  assert.equal(classifyDispute(finding('f2', 'major', 1)), 'major');
  assert.equal(classifyDispute(finding('f3', 'contributor-conflict', 1)), 'contributor-conflict');
  assert.equal(classifyDispute(finding('f4', 'deadlock', 1)), 'deadlock');
  assert.equal(classifyDispute(finding('f5', 'business-ruling', 1)), 'business-ruling');
  assert.throws(() => classifyDispute(finding('f9', 'minor', 1)), isDisputeError('DISPUTE_LEVEL_UNKNOWN'));
  assert.deepEqual(
    DISPUTE_ROUND_LIMITS,
    { blocking: 2, major: 2, 'contributor-conflict': 1, deadlock: 1, 'business-ruling': null },
  );
});

test('ORC-05 阻断级：两轮内生产者自修且每轮新 Run，超轮次保留「未通过 QC」不交付', () => {
  const first = nextDisputeAction('blocking', 0);
  assert.deepEqual(first, {
    level: 'blocking', action: 'new-self-repair-run', actor: 'producer',
    autonomyLevel: 'A0', newRun: true, fallback: null,
  });
  assert.equal(nextDisputeAction('blocking', 1).action, 'new-self-repair-run');
  const over = nextDisputeAction('blocking', 2);
  assert.equal(over.action, 'mark-qc-not-passed');
  assert.equal(over.newRun, false);
  assert.equal(over.fallback?.disposition, 'qc-not-passed-no-delivery');
  assert.equal(over.fallback?.deliverable, false);
});

test('ORC-05 重要级：数字数据管理负责人裁决，两轮不过取保守口径并标注', () => {
  const within = nextDisputeAction('major', 1);
  assert.equal(within.action, 'owner-adjudication');
  assert.equal(within.actor, 'data-management-owner');
  assert.equal(within.autonomyLevel, 'A0');
  const over = nextDisputeAction('major', 2);
  assert.equal(over.action, 'conservative-baseline');
  assert.equal(over.fallback?.disposition, 'conservative-wording-marked');
  assert.equal(over.fallback?.deliverable, true);
});

test('ORC-05 供稿意见对立：上限 1 轮由负责人裁，超限两条意见都进 A1 决定包不静默择一', () => {
  const within = nextDisputeAction('contributor-conflict', 0);
  assert.equal(within.action, 'owner-adjudication');
  assert.equal(within.actor, 'data-management-owner');
  const over = nextDisputeAction('contributor-conflict', 1);
  assert.equal(over.autonomyLevel, 'A1');
  assert.equal(over.fallback?.disposition, 'both-opinions-into-package');
  assert.equal(over.fallback?.deliverable, false);
});

test('ORC-05 僵局：换模型族的仲裁 Run 新 Run 起裁，仲裁轮次上限 1，仍不定转 A1 带双方证据', () => {
  const arbitrate = nextDisputeAction('deadlock', 0);
  assert.equal(arbitrate.action, 'arbitration-run');
  assert.equal(arbitrate.actor, 'arbitration-run');
  assert.equal(arbitrate.newRun, true);
  assert.equal(nextDisputeAction('deadlock', 1).action, 'escalate-human-package');
  const over = nextDisputeAction('deadlock', 1);
  assert.equal(over.autonomyLevel, 'A1');
  assert.equal(over.fallback?.disposition, 'human-package-with-evidence');
});

test('ORC-05 同一发现反复出现：非僵局级别升级为僵局仲裁，仲裁轮次从 0 起算', () => {
  const escalated = nextDisputeAction('major', 2, true);
  assert.equal(escalated.level, 'major');
  assert.equal(escalated.action, 'arbitration-run');
  assert.equal(escalated.newRun, true);
  assert.equal(nextDisputeAction('major', 0, false).action, 'owner-adjudication');
});

test('ORC-05 业务裁定：现任岗位的人以 A1 决定包处理，无轮次上限', () => {
  const ruling = nextDisputeAction('business-ruling', 0);
  assert.equal(ruling.action, 'human-ruling');
  assert.equal(ruling.actor, 'incumbent-role-holder');
  assert.equal(ruling.autonomyLevel, 'A1');
  assert.equal(nextDisputeAction('business-ruling', 5).action, 'human-ruling');
});

test('ORC-05 僵局仲裁只裁被指定的那一条发现，目标缺失报错', () => {
  const findings = [finding('f1', 'deadlock', 3), finding('f2', 'major', 7, 9)];
  const scoped = arbitrationScope(findings, 'f1');
  assert.deepEqual(scoped, finding('f1', 'deadlock', 3));
  assert.throws(() => arbitrationScope(findings, 'f404'), isDisputeError('ARBITRATION_TARGET_NOT_FOUND'));
});

test('ORC-05 返修请求：只含受影响行区间（重叠合并），新 Run 编号与被修 Run 不同', () => {
  const candidate = { candidateId: 'cand-1', revision: 'r2', lines: Array.from({ length: 20 }, (_, index) => `line-${index + 1}`) };
  const request = buildRepairRequest(
    [finding('f3', 'major', 9, 11), finding('f1', 'blocking', 3, 4), finding('f2', 'blocking', 4)],
    candidate,
    'run-7',
  );
  assert.equal(request.runId, 'repair-run-7');
  assert.notEqual(request.runId, request.repairedRunId);
  assert.equal(request.baseCandidateId, 'cand-1');
  assert.equal(request.baseRevision, 'r2');
  assert.deepEqual(request.items, [
    { findingIds: ['f1', 'f2'], startLine: 3, endLine: 4 },
    { findingIds: ['f3'], startLine: 9, endLine: 11 },
  ]);
  assert.equal(MAX_REPAIR_ROUNDS, 2);
  assert.throws(() => buildRepairRequest([], candidate, 'run-7'), isRepairError('REPAIR_NO_FINDINGS'));
  assert.throws(
    () => buildRepairRequest([finding('f1', 'blocking', 99)], candidate, 'run-7'),
    isRepairError('REPAIR_LOCATION_INVALID'),
  );
});

test('ORC-05 范围校验：未涉行与原版本一致放行，未涉行被改动抛 REPAIR_SCOPE_VIOLATION', () => {
  const before = ['引言', '背景', '数据键 A', '口径说明'].join('\n');
  const touched = ['引言', '背景', '数据键 A（修订）', '口径说明'].join('\n');
  const findings = [finding('f1', 'major', 3)];
  assert.doesNotThrow(() => verifyUnaffected(before, touched, findings));
  const outOfScope = ['数据键 A', '背景', '引言', '口径说明'].join('\n');
  assert.throws(() => verifyUnaffected(before, outOfScope, findings), isRepairError('REPAIR_SCOPE_VIOLATION'));
  const truncated = ['引言', '背景'].join('\n');
  assert.throws(() => verifyUnaffected(before, truncated, findings), isRepairError('REPAIR_SCOPE_VIOLATION'));
});

test('ORC-05 修改说明绑定新修订；两轮仍不合格转裁决或保留「未通过」', () => {
  assert.deepEqual(createChangeNote('r3', '仅按发现 f1、f2 修订第 3-4 行的引用位置'), {
    revision: 'r3',
    note: '仅按发现 f1、f2 修订第 3-4 行的引用位置',
  });
  assert.throws(() => createChangeNote('', '说明'), isRepairError('REPAIR_REVISION_EMPTY'));
  assert.throws(() => createChangeNote('r3', '   '), isRepairError('REPAIR_NOTE_EMPTY'));
  assert.equal(repairVerdict(0).outcome, 'repair-again');
  assert.equal(repairVerdict(1).outcome, 'repair-again');
  assert.equal(repairVerdict(1).withinRoundLimit, true);
  const over = repairVerdict(2);
  assert.equal(over.outcome, 'escalate-or-keep-failed');
  assert.equal(over.withinRoundLimit, false);
  assert.throws(() => repairVerdict(-1), isRepairError('REPAIR_ROUNDS_INVALID'));
});
