import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeBatchNotObserved,
  closeIssue,
  effectiveMatchOf,
  emptyIssueLedger,
  observationsOfIssue,
  recordBatch,
  reevaluate,
  IssueLedgerError,
} from '../src/review/index.js';
import type { FindingFact, IssueLedger, IssueObservation, IssueRecord } from '../src/review/index.js';

const keyedPolicy = { 'data-gap': ['subjectId', 'metric'] };

const keyedFinding = (key: string, subjectId: string, metric: string): FindingFact => ({
  key,
  kind: 'data-gap',
  severity: 'warning',
  summary: `指标缺口 ${metric}`,
  fields: { subjectId, metric },
});

const plainFinding = (key: string, summary: string, fields?: Record<string, string>): FindingFact => ({
  key,
  kind: 'data-gap',
  summary,
  fields,
});

const recordFirstBatch = (findings: readonly FindingFact[]) =>
  recordBatch(emptyIssueLedger(), {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings,
  });

const ledgerCode = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof IssueLedgerError && error.code === expected);
};

test('QCP-06: 两批同业务键 → 一个问题两条观察各自可查，第二批 CERTAIN 挂接', () => {
  const first = recordFirstBatch([keyedFinding('f-1', 'S1', '血压')]);
  assert.deepEqual([...first.created], ['issue-batch-1#run-1#1']);
  assert.deepEqual([...first.linkedCertain], []);
  const second = recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [keyedFinding('f-2', 'S1', '血压')],
  });
  assert.deepEqual([...second.created], []);
  assert.deepEqual([...second.linkedCertain], ['issue-batch-1#run-1#1']);
  assert.equal(second.ledger.issues.length, 1);
  const issue = second.ledger.issues[0];
  assert.equal(issue.state, 'OPEN');
  assert.equal(issue.businessKey, 'data-gap|subjectId=S1|metric=血压');
  assert.equal(issue.lastObservedBatchId, 'batch-2');
  assert.equal(issue.lastObservedAt, '2026-01-02T00:00:00Z');
  const observations = observationsOfIssue(second.ledger, issue.issueId);
  assert.deepEqual(observations.map((o) => o.observationId), ['batch-1#run-1#1', 'batch-2#run-2#1']);
  assert.deepEqual(observations.map((o) => o.match), ['NEW', 'CERTAIN']);
  assert.deepEqual(observations.map((o) => o.status), ['CONFIRMED', 'CONFIRMED']);
});

test('QCP-06: 种类未声明且标题归一化相同 → 后批 UNCERTAIN 待重评，CONFIRM_LINK 后有效匹配转 CERTAIN', () => {
  const first = recordBatch(emptyIssueLedger(), {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-1', '  随访  缺失 ')],
  });
  const second = recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-2', '随访 缺失')],
  });
  assert.deepEqual([...second.created], []);
  assert.deepEqual([...second.linkedUncertain], ['issue-batch-1#run-1#1']);
  const observations = observationsOfIssue(second.ledger, 'issue-batch-1#run-1#1');
  assert.deepEqual(observations.map((o) => o.match), ['NEW', 'UNCERTAIN']);
  assert.deepEqual(observations.map((o) => o.status), ['CONFIRMED', 'PENDING_REVIEW']);
  const confirmed = reevaluate(second.ledger, {
    observationId: 'batch-2#run-2#1',
    decision: 'CONFIRM_LINK',
    by: 'reviewer-1',
    at: '2026-01-03T00:00:00Z',
  });
  const linked = confirmed.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.ok(linked);
  assert.equal(linked.match, 'UNCERTAIN');
  assert.equal(effectiveMatchOf(linked), 'CERTAIN');
  assert.equal(linked.status, 'CONFIRMED');
  const untouched = confirmed.observations.find((o) => o.observationId === 'batch-1#run-1#1');
  assert.ok(untouched);
  assert.equal(untouched.match, 'NEW');
  assert.equal(untouched.status, 'CONFIRMED');
});

test('QCP-06: 不确定匹配 SEPARATE → 拆出第二个问题，观察有效匹配转 NEW', () => {
  const first = recordBatch(emptyIssueLedger(), {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-1', '随访 缺失')],
  });
  const second = recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-2', '随访 缺失')],
  });
  const split = reevaluate(second.ledger, {
    observationId: 'batch-2#run-2#1',
    decision: 'SEPARATE',
    by: 'reviewer-1',
    at: '2026-01-03T00:00:00Z',
  });
  assert.equal(split.issues.length, 2);
  const moved = split.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.ok(moved);
  assert.equal(moved.issueId, 'issue-batch-2#run-2#1');
  assert.equal(moved.match, 'UNCERTAIN');
  assert.equal(effectiveMatchOf(moved), 'NEW');
  assert.equal(moved.status, 'CONFIRMED');
  assert.equal(observationsOfIssue(split, 'issue-batch-1#run-1#1').length, 1);
  assert.equal(observationsOfIssue(split, 'issue-batch-2#run-2#1').length, 1);
  const origin = split.issues.find((issue) => issue.issueId === 'issue-batch-1#run-1#1');
  assert.ok(origin);
  assert.equal(origin.lastObservedBatchId, 'batch-1');
  const separateIssue = split.issues.find((issue) => issue.issueId === 'issue-batch-2#run-2#1');
  assert.ok(separateIssue);
  assert.equal(separateIssue.state, 'OPEN');
  assert.equal(separateIssue.openedByObservationId, 'batch-2#run-2#1');
});

test('QCP-06: 声明字段缺失 → 降级为标题不确定匹配', () => {
  const first = recordFirstBatch([plainFinding('f-1', '缺失字段', { subjectId: 'S1' })]);
  const second = recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [plainFinding('f-2', '缺失字段')],
  });
  assert.equal(first.ledger.issues[0].businessKey, undefined);
  assert.deepEqual([...second.created], []);
  assert.deepEqual([...second.linkedUncertain], ['issue-batch-1#run-1#1']);
});

test('QCP-06: 第二批未观察 → unobservedBatchCount 累计且 state 仍 OPEN', () => {
  const first = recordFirstBatch([keyedFinding('f-1', 'S1', '血压')]);
  const issueId = first.created[0];
  const counted = closeBatchNotObserved(first.ledger, { appId: 'app-1', batchId: 'batch-2', observedIssueIds: [] });
  assert.equal(counted.issues[0].unobservedBatchCount, 1);
  assert.equal(counted.issues[0].lastUnobservedBatchId, 'batch-2');
  assert.equal(counted.issues[0].state, 'OPEN');
  const kept = closeBatchNotObserved(first.ledger, { appId: 'app-1', batchId: 'batch-2', observedIssueIds: [issueId] });
  assert.equal(kept.issues[0].unobservedBatchCount, 0);
  const otherApp = closeBatchNotObserved(first.ledger, { appId: 'app-2', batchId: 'batch-2', observedIssueIds: [] });
  assert.equal(otherApp.issues[0].unobservedBatchCount, 0);
});

test('QCP-06: 重复投递同一批 → duplicate=true 且账本不变', () => {
  const first = recordFirstBatch([keyedFinding('f-1', 'S1', '血压')]);
  const again = recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [keyedFinding('f-1', 'S1', '血压')],
  });
  assert.equal(again.duplicate, true);
  assert.deepEqual([...again.created], []);
  assert.deepEqual([...again.linkedCertain], []);
  assert.deepEqual(again.ledger, first.ledger);
});

test('QCP-06: 显式关闭后同键再来 → 新建问题不复活旧问题', () => {
  const first = recordFirstBatch([keyedFinding('f-1', 'S1', '血压')]);
  const issueId = first.created[0];
  const closed = closeIssue(first.ledger, { issueId, by: 'operator-1', at: '2026-01-05T00:00:00Z', reason: '已修复' });
  assert.equal(closed.issues[0].state, 'CLOSED');
  assert.equal(closed.issues[0].closedBy, 'operator-1');
  assert.equal(closed.issues[0].closeReason, '已修复');
  const next = recordBatch(closed, {
    appId: 'app-1',
    batchId: 'batch-3',
    runId: 'run-3',
    observedAt: '2026-01-06T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [keyedFinding('f-3', 'S1', '血压')],
  });
  assert.deepEqual([...next.created], ['issue-batch-3#run-3#1']);
  assert.equal(next.ledger.issues.length, 2);
  ledgerCode(() => closeIssue(closed, { issueId, by: 'operator-1', at: '2026-01-07T00:00:00Z', reason: '再次关闭' }), 'ISSUE_ALREADY_CLOSED');
});

test('QCP-06: 结果深冻结且同一输入两次结果 deepEqual', () => {
  const input = {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [keyedFinding('f-1', 'S1', '血压')],
  };
  const a = recordBatch(emptyIssueLedger(), input);
  const b = recordBatch(emptyIssueLedger(), input);
  assert.deepEqual(a, b);
  assert.ok(Object.isFrozen(a.ledger));
  assert.ok(Object.isFrozen(a.ledger.issues));
  assert.ok(Object.isFrozen(a.ledger.observations));
  assert.ok(Object.isFrozen(a.ledger.issues[0]));
  assert.ok(Object.isFrozen(a.ledger.observations[0]));
  const counted = closeBatchNotObserved(a.ledger, { appId: 'app-1', batchId: 'batch-2', observedIssueIds: [] });
  assert.ok(Object.isFrozen(counted));
  const closed = closeIssue(counted, { issueId: 'issue-batch-1#run-1#1', by: 'o', at: '2026-01-05T00:00:00Z', reason: 'r' });
  assert.ok(Object.isFrozen(closed));
  const pending = recordBatch(recordFirstBatch([plainFinding('f-1', '随访 缺失')]).ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-2', '随访 缺失')],
  });
  const split = reevaluate(pending.ledger, { observationId: 'batch-2#run-2#1', decision: 'SEPARATE', by: 'o', at: '2026-01-06T00:00:00Z' });
  assert.ok(Object.isFrozen(split));
  assert.ok(Object.isFrozen(observationsOfIssue(split, 'issue-batch-1#run-1#1')));
});

test('QCP-06: 入参为空或目标不存在 → 抛对应错误码', () => {
  const empty = emptyIssueLedger();
  const base = {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: keyedPolicy,
    findings: [],
  };
  ledgerCode(() => recordBatch(empty, { ...base, appId: '' }), 'ISSUE_LEDGER_INPUT_INVALID');
  ledgerCode(() => recordBatch(empty, { ...base, batchId: '  ' }), 'ISSUE_LEDGER_INPUT_INVALID');
  ledgerCode(() => recordBatch(empty, { ...base, runId: '' }), 'ISSUE_LEDGER_INPUT_INVALID');
  ledgerCode(() => recordBatch(empty, { ...base, observedAt: '' }), 'ISSUE_LEDGER_INPUT_INVALID');
  ledgerCode(() => closeBatchNotObserved(empty, { appId: '', batchId: 'batch-1', observedIssueIds: [] }), 'ISSUE_LEDGER_INPUT_INVALID');
  ledgerCode(() => reevaluate(empty, { observationId: 'no-such', decision: 'CONFIRM_LINK', by: 'o', at: '2026-01-01T00:00:00Z' }), 'ISSUE_NOT_FOUND');
  ledgerCode(() => closeIssue(empty, { issueId: 'no-such', by: 'o', at: '2026-01-01T00:00:00Z', reason: 'r' }), 'ISSUE_NOT_FOUND');
  const first = recordFirstBatch([keyedFinding('f-1', 'S1', '血压')]);
  ledgerCode(
    () => reevaluate(first.ledger, { observationId: 'batch-1#run-1#1', decision: 'CONFIRM_LINK', by: 'o', at: '2026-01-02T00:00:00Z' }),
    'ISSUE_REEVALUATE_NOT_PENDING',
  );
  ledgerCode(() => closeIssue(first.ledger, { issueId: 'issue-batch-1#run-1#1', by: '', at: '2026-01-02T00:00:00Z', reason: 'r' }), 'ISSUE_LEDGER_INPUT_INVALID');
});

const pendingLedger = () => {
  const first = recordBatch(emptyIssueLedger(), {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-1', '随访 缺失')],
  });
  return recordBatch(first.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-2', '随访 缺失')],
  });
};

test('QCP-06: CONFIRM_LINK 保留原 match，写入有效匹配与判定记录（by / at）', () => {
  const pending = pendingLedger();
  const confirmed = reevaluate(pending.ledger, {
    observationId: 'batch-2#run-2#1',
    decision: 'CONFIRM_LINK',
    by: 'reviewer-1',
    at: '2026-01-03T00:00:00Z',
  });
  const linked = confirmed.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.ok(linked);
  assert.equal(linked.match, 'UNCERTAIN');
  assert.equal(linked.effectiveMatch, 'CERTAIN');
  assert.equal(linked.reevaluatedBy, 'reviewer-1');
  assert.equal(linked.reevaluatedAt, '2026-01-03T00:00:00Z');
  const confirmObservation = pending.ledger.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.equal(confirmObservation?.match, 'UNCERTAIN');
  const issue = confirmed.issues.find((entry) => entry.issueId === 'issue-batch-1#run-1#1');
  assert.ok(issue);
  assert.deepEqual(issue.decisions, [{
    observationId: 'batch-2#run-2#1',
    decision: 'CONFIRM_LINK',
    by: 'reviewer-1',
    at: '2026-01-03T00:00:00Z',
  }]);
  assert.ok(Object.isFrozen(issue.decisions));
});

test('QCP-06: SEPARATE 新问题记 splitFrom / splitAt，原问题保持 OPEN 持键', () => {
  const titleCollision = recordBatch(emptyIssueLedger(), {
    appId: 'app-1',
    batchId: 'batch-1',
    runId: 'run-1',
    observedAt: '2026-01-01T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-1', '随访 缺失')],
  });
  const second = recordBatch(titleCollision.ledger, {
    appId: 'app-1',
    batchId: 'batch-2',
    runId: 'run-2',
    observedAt: '2026-01-02T00:00:00Z',
    businessKeyPolicy: {},
    findings: [plainFinding('f-2', '随访 缺失')],
  });
  const split = reevaluate(second.ledger, {
    observationId: 'batch-2#run-2#1',
    decision: 'SEPARATE',
    by: 'reviewer-2',
    at: '2026-01-04T00:00:00Z',
  });
  const separateIssue = split.issues.find((entry) => entry.issueId === 'issue-batch-2#run-2#1');
  assert.ok(separateIssue);
  assert.equal(separateIssue.splitFrom, 'issue-batch-1#run-1#1');
  assert.equal(separateIssue.splitAt, '2026-01-04T00:00:00Z');
  assert.equal(separateIssue.businessKey, undefined);
  assert.equal(observationsOfIssue(split, 'issue-batch-2#run-2#1')[0].reevaluatedBy, 'reviewer-2');
  const origin = split.issues.find((entry) => entry.issueId === 'issue-batch-1#run-1#1');
  assert.ok(origin);
  assert.equal(origin.state, 'OPEN');
  assert.equal(origin.decisions?.[0].decision, 'SEPARATE');
});

test('QCP-06: 旧格式台账（无 decisions / splitFrom / effectiveMatch）读入与判定不变', () => {
  const pending = pendingLedger();
  const legacy: IssueLedger = {
    issues: pending.ledger.issues.map((issue) => {
      const { decisions: _decisions, splitFrom: _splitFrom, splitAt: _splitAt, ...rest } = issue;
      return rest as IssueRecord;
    }),
    observations: pending.ledger.observations.map((observation) => {
      const { effectiveMatch: _effectiveMatch, reevaluatedBy: _by, reevaluatedAt: _at, ...rest } = observation;
      return rest as IssueObservation;
    }),
  };
  assert.equal(legacy.observations.find((o) => o.observationId === 'batch-2#run-2#1')?.match, 'UNCERTAIN');
  const legacyObs = legacy.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.ok(legacyObs);
  assert.equal(effectiveMatchOf(legacyObs), 'UNCERTAIN');
  const confirmed = reevaluate(legacy, {
    observationId: 'batch-2#run-2#1',
    decision: 'CONFIRM_LINK',
    by: 'reviewer-1',
    at: '2026-01-03T00:00:00Z',
  });
  const linked = confirmed.observations.find((o) => o.observationId === 'batch-2#run-2#1');
  assert.ok(linked);
  assert.equal(effectiveMatchOf(linked), 'CERTAIN');
  const issue = confirmed.issues.find((entry) => entry.issueId === 'issue-batch-1#run-1#1');
  assert.deepEqual(issue?.decisions?.length, 1);
  const kept = closeBatchNotObserved(legacy, { appId: 'app-1', batchId: 'batch-3', observedIssueIds: [] });
  assert.equal(kept.issues[0].unobservedBatchCount, 1);
});
