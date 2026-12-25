// EL-11 未认领纠错 SLA：已配 SLA 提醒/升级并写审计；未配 SLA 列入积压不静默丢弃；
// 系统绝不自动执行 NO_REUSABLE/删除/激活；人工带理由重开产生新审计与新尝试且保留旧记录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  createCorrectionIntake,
  evaluateUnclaimedCorrections,
  type SlaConfig,
  type UnclaimedCorrectionInput,
} from '../src/learning/correction-intake.js';

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

const NOW = '2026-12-22T12:00:00.000Z';
const HOUR = 60 * 60 * 1000;

function hoursAgo(hours: number): string {
  return new Date(Date.parse(NOW) - hours * HOUR).toISOString();
}

const corrections: UnclaimedCorrectionInput[] = [
  { correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(30), state: 'CORRECTED' },
  { correctionId: 'corr-2', projectId: 'proj-b', reasonCode: 'METADATA', createdAt: hoursAgo(30), state: 'CORRECTED' },
  { correctionId: 'corr-3', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(30), claimedBy: 'user:syn-002' },
  { correctionId: 'corr-4', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(2), state: 'CORRECTED' },
];

const slaConfig: SlaConfig = {
  default: { reminderAfterHours: 24, escalationAfterHours: 48 },
  projects: { 'proj-a': { reminderAfterHours: 4, escalationAfterHours: 24 } },
};

test('已配 SLA 达到阈值产生提醒与审计升级记录；已认领与未达阈值不产生', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const result = intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.deepEqual(result.reminders.map((item) => item.correctionId), ['corr-1', 'corr-2']);
  assert.deepEqual(result.escalations.map((item) => item.correctionId), ['corr-1']);
  assert.equal(result.backlog.length, 0);
  assert.equal(result.reminders.every((item) => item.autoAction === 'NONE'), true);
  assert.equal(result.escalations.every((item) => item.autoAction === 'NONE' && item.kind === 'ESCALATION'), true);
  assert.equal(result.reminders.find((item) => item.correctionId === 'corr-1')?.unclaimedHours, 30);
  assert.ok(result.audit.some((item) => item.action === 'correction.unclaimed.reminder' && item.correctionId === 'corr-2'));
  assert.ok(result.audit.some((item) => item.action === 'correction.unclaimed.escalated' && item.correctionId === 'corr-1'));
  assert.equal(result.audit.some((item) => item.correctionId === 'corr-3'), false);
  assert.equal(result.audit.some((item) => item.correctionId === 'corr-4'), false);
  // 系统绝不自动执行 NO_REUSABLE、删除或激活。
  assert.equal(result.autoDispositions.length, 0);
  assert.equal(result.autoDispositionCount, 0);
  assert.equal(JSON.stringify(result).includes('NO_REUSABLE'), false);
  // 输入记录未被改写（仍为 CORRECTED，未变 NO_REUSABLE，未被删除）。
  assert.equal(corrections[0]?.state, 'CORRECTED');
  assert.equal(corrections.length, 4);
});

test('未配置 SLA 的纠错列入积压清单，不静默丢弃', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const result = intake.evaluateUnclaimed({ corrections: corrections.slice(0, 2), now: NOW });
  assert.equal(result.reminders.length, 0);
  assert.equal(result.escalations.length, 0);
  assert.deepEqual(result.backlog.map((item) => item.correctionId).sort(), ['corr-1', 'corr-2']);
  assert.equal(result.backlog.every((item) => item.reason === 'SLA_NOT_CONFIGURED'), true);
  assert.equal(result.autoDispositions.length, 0);
});

test('开关关闭时提醒/升级暂停但积压保留可查', () => {
  const intake = createCorrectionIntake({ enabled: () => false });
  const result = intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.equal(result.reminders.length, 0);
  assert.equal(result.escalations.length, 0);
  assert.equal(result.audit.length, 0);
  assert.deepEqual(result.backlog.map((item) => item.correctionId).sort(), ['corr-1', 'corr-2', 'corr-4']);
  assert.equal(result.backlog.every((item) => item.reason === 'SLA_PROCESSING_PAUSED'), true);
});

test('人工带理由重开产生新尝试与新审计记录，保留旧记录不覆盖', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  const operator = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  const first = intake.reopenCorrection({
    correctionId: 'corr-1', operator, reason: '补充原始证据后重新核实', now: '2026-12-22T13:00:00.000Z',
  });
  assert.equal(first.state, 'REOPENED');
  assert.equal(first.attempt, 2);
  assert.equal(first.previousAttempt, 1);
  assert.equal(first.operator, 'user:syn-001');
  assert.equal(first.auditRecord.action, 'correction.reopened');
  assert.equal(first.auditRecord.attempt, 2);
  assert.equal(first.auditRecord.autoAction, 'NONE');
  assert.equal(first.priorAttempts.length, 1);
  assert.equal(first.priorAttempts[0]?.attempt, 1);
  assert.equal(first.priorAttempts[0]?.kind, 'ORIGINAL');
  assert.equal(first.attempts.length, 2);
  const firstSnapshot = JSON.stringify(first.attempts);

  const second = intake.reopenCorrection({
    correctionId: 'corr-1', operator, reason: '再次核实未认领原因', now: '2026-12-22T14:00:00.000Z',
  });
  assert.equal(second.attempt, 3);
  assert.equal(second.previousAttempt, 2);
  assert.equal(second.priorAttempts.length, 2);
  assert.equal(second.priorAttempts[0]?.kind, 'ORIGINAL');
  assert.equal(second.priorAttempts[1]?.attempt, 2);
  assert.equal(second.priorAttempts[1]?.reason, '补充原始证据后重新核实');
  assert.equal(JSON.stringify(second.priorAttempts.slice(0, 1)), JSON.stringify([first.attempts[0]]));
  assert.ok(JSON.stringify(first.attempts).length <= firstSnapshot.length + 10);
  assert.equal(intake.auditRecords().filter((item) => item.action === 'correction.reopened').length, 2);
  assert.equal(intake.attemptsOf('corr-1').length, 3);
});

test('重开只能由授权人员带理由发起；模型/插件/跨项目/缺理由被拒；关闭时拒绝写入', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  const operator = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator: { ...operator, authorized: false }, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator: { ...operator, kind: 'model' }, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator: { ...operator, kind: 'plugin' }, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator: { ...operator, projectId: 'proj-b' }, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator, reason: '   ', now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator, reason: 'C:\\secret\\reason', now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.equal(intake.attemptsOf('corr-1').length, 1);
  const disabled = createCorrectionIntake({ enabled: () => false });
  assert.throws(
    () => disabled.reopenCorrection({ correctionId: 'corr-1', operator, reason: '合成理由', now: NOW }),
    code('CLINICAL_CORRECTION_DISABLED'),
  );
});

test('非法输入与无效 SLA 规则被拒', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  assert.throws(
    () => intake.evaluateUnclaimed({ corrections: [{ correctionId: 'x', projectId: 'p', createdAt: 'not-a-date' }], now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.throws(
    () => intake.evaluateUnclaimed({
      corrections: [corrections[0]!], slaConfig: { default: { reminderAfterHours: 10, escalationAfterHours: 2 } }, now: NOW,
    }),
    code('CORRECTION_INPUT_INVALID'),
  );
});

test('缺登记原件重开按 CORRECTION_INPUT_INVALID 拒绝且无尝试/审计/项目绑定副作用；登记后可重开保留原件时间', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const operator = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-b', authorized: true };
  const createdAt = hoursAgo(30);
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-missing', operator, reason: '合成理由', now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.deepEqual(intake.attemptsOf('corr-missing'), []);
  assert.equal(intake.auditRecords().some((item) => item.correctionId === 'corr-missing'), false);

  intake.registerCorrections([
    { correctionId: 'corr-missing', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
  ]);
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-missing', operator, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  const reopened = intake.reopenCorrection({
    correctionId: 'corr-missing',
    operator: { ...operator, projectId: 'proj-a' },
    reason: '补充原件后重新核实',
    now: '2026-12-22T13:00:00.000Z',
  });
  assert.equal(reopened.state, 'REOPENED');
  assert.equal(reopened.attempt, 2);
  assert.equal(reopened.priorAttempts.length, 1);
  assert.equal(reopened.priorAttempts[0]?.kind, 'ORIGINAL');
  assert.equal(reopened.priorAttempts[0]?.openedAt, createdAt);
  assert.equal(intake.attemptsOf('corr-missing').length, 2);
  assert.equal(intake.auditRecords().filter((item) => item.action === 'correction.reopened').length, 1);
});

test('同 id 跨项目登记或评估冲突被拒且不改归属；原项目仍可重开', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const createdAt = hoursAgo(30);
  const opA = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  const opB = { ...opA, projectId: 'proj-b' };
  intake.registerCorrections([
    { correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
  ]);
  const conflict = [{ correctionId: 'corr-1', projectId: 'proj-b', reasonCode: 'QC', createdAt, state: 'CORRECTED' }];
  assert.throws(() => intake.registerCorrections(conflict), code('CORRECTION_INPUT_INVALID'));
  assert.throws(() => intake.evaluateUnclaimed({ corrections: conflict, slaConfig, now: NOW }), code('CORRECTION_INPUT_INVALID'));
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-1', operator: opB, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  const attempted = intake.attemptsOf('corr-1');
  assert.equal(attempted.length, 1);
  assert.equal(attempted[0]?.openedAt, createdAt);
  const reopened = intake.reopenCorrection({ correctionId: 'corr-1', operator: opA, reason: '原材料核实后重开', now: NOW });
  assert.equal(reopened.state, 'REOPENED');
  assert.equal(reopened.attempt, 2);
  assert.equal(reopened.priorAttempts[0]?.openedAt, createdAt);
});

test('同域重放不改原历史；批内冲突与批尾非法整批零写；评估失败零登记', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const createdAt = hoursAgo(30);
  const opA = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  intake.registerCorrections([
    { correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
  ]);
  intake.reopenCorrection({ correctionId: 'corr-1', operator: opA, reason: '补充证据后重开', now: NOW });
  const history = JSON.stringify(intake.attemptsOf('corr-1'));
  intake.registerCorrections([
    { correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(1), state: 'CORRECTED' },
  ]);
  assert.equal(JSON.stringify(intake.attemptsOf('corr-1')), history);

  assert.throws(() => intake.registerCorrections([
    { correctionId: 'corr-dup', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
    { correctionId: 'corr-dup', projectId: 'proj-b', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
  ]), code('CORRECTION_INPUT_INVALID'));
  assert.deepEqual(intake.attemptsOf('corr-dup'), []);

  assert.throws(() => intake.registerCorrections([
    { correctionId: 'corr-ok', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
    { correctionId: 'corr-bad', projectId: 'proj-a', reasonCode: 'QC', createdAt: 'not-a-date', state: 'CORRECTED' },
  ]), code('CORRECTION_INPUT_INVALID'));
  assert.deepEqual(intake.attemptsOf('corr-ok'), []);
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-ok', operator: opA, reason: '合成理由', now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );

  const auditBefore = JSON.stringify(intake.auditRecords());
  assert.throws(() => intake.evaluateUnclaimed({
    corrections: [{ correctionId: 'corr-eval', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' }],
    slaConfig: { default: { reminderAfterHours: 10, escalationAfterHours: 2 } },
    now: NOW,
  }), code('CORRECTION_INPUT_INVALID'));
  assert.deepEqual(intake.attemptsOf('corr-eval'), []);
  assert.throws(() => intake.evaluateUnclaimed({
    corrections: [
      { correctionId: 'corr-eval2', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
      { correctionId: 'corr-eval-bad', projectId: 'proj-a', reasonCode: 'QC', createdAt: 'not-a-date', state: 'CORRECTED' },
    ],
    slaConfig,
    now: NOW,
  }), code('CORRECTION_INPUT_INVALID'));
  assert.deepEqual(intake.attemptsOf('corr-eval2'), []);
  assert.equal(JSON.stringify(intake.auditRecords()), auditBefore);
});

test('缺件失败重开不入绑定，异域首次合法登记可用且不改原件时间', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const createdAt = hoursAgo(30);
  const opA = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  const opB = { ...opA, projectId: 'proj-b' };
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-fresh', operator: opB, reason: '合成理由', now: NOW }),
    code('CORRECTION_INPUT_INVALID'),
  );
  intake.registerCorrections([
    { correctionId: 'corr-fresh', projectId: 'proj-a', reasonCode: 'QC', createdAt, state: 'CORRECTED' },
  ]);
  assert.equal(intake.attemptsOf('corr-fresh')[0]?.openedAt, createdAt);
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-fresh', operator: opB, reason: '合成理由', now: NOW }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  const reopened = intake.reopenCorrection({ correctionId: 'corr-fresh', operator: opA, reason: '补充证据后重开', now: NOW });
  assert.equal(reopened.attempt, 2);
  assert.equal(reopened.priorAttempts[0]?.openedAt, createdAt);
});

test('禁用时缺件重开优先 CLINICAL_CORRECTION_DISABLED；禁用评估无新登记且保留积压', () => {
  const intake = createCorrectionIntake({ enabled: () => false });
  const operator = { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-a', authorized: true };
  assert.throws(
    () => intake.reopenCorrection({ correctionId: 'corr-missing', operator, reason: '合成理由', now: NOW }),
    code('CLINICAL_CORRECTION_DISABLED'),
  );
  const result = intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.deepEqual(result.backlog.map((item) => item.correctionId).sort(), ['corr-1', 'corr-2', 'corr-4']);
  assert.equal(result.backlog.every((item) => item.reason === 'SLA_PROCESSING_PAUSED'), true);
  assert.equal(intake.attemptsOf('corr-1').length, 0);
  assert.equal(intake.auditRecords().length, 0);
});

test('重复轮询内存评估只追加并返回新增 audit，提醒与升级每轮仍返回', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const input = {
    corrections: [{ correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(30), state: 'CORRECTED' }],
    slaConfig,
    now: NOW,
  };
  const first = intake.evaluateUnclaimed(input);
  assert.equal(first.reminders.length, 1);
  assert.equal(first.escalations.length, 1);
  assert.deepEqual(first.audit.map((item) => item.action).sort(), ['correction.unclaimed.escalated', 'correction.unclaimed.reminder']);
  const second = intake.evaluateUnclaimed(input);
  assert.equal(second.reminders.length, 1);
  assert.equal(second.escalations.length, 1);
  assert.equal(second.audit.length, 0);
  const audit = intake.auditRecords();
  assert.equal(audit.length, 2);
  assert.equal(audit.filter((item) => item.action === 'correction.unclaimed.reminder').length, 1);
  assert.equal(audit.filter((item) => item.action === 'correction.unclaimed.escalated').length, 1);
  // 纯计算函数无跨次状态，重复调用仍返回完整计算清单。
  const pureFirst = evaluateUnclaimedCorrections({ corrections: input.corrections, slaConfig, now: NOW, enabled: true });
  const pureSecond = evaluateUnclaimedCorrections({ corrections: input.corrections, slaConfig, now: NOW, enabled: true });
  assert.equal(pureFirst.audit.length, 2);
  assert.deepEqual(pureSecond.audit, pureFirst.audit);
});

test('同批重复与跨日期、不同尝试或规则产生独立 audit，动作互不覆盖', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const base = { correctionId: 'corr-1', projectId: 'proj-a', reasonCode: 'QC', createdAt: hoursAgo(30), state: 'CORRECTED' };
  const sameBatch = intake.evaluateUnclaimed({ corrections: [base, { ...base }], slaConfig, now: NOW });
  assert.deepEqual(sameBatch.audit.map((item) => item.action).sort(), ['correction.unclaimed.escalated', 'correction.unclaimed.reminder']);

  const nextDay = new Date(Date.parse(NOW) + 24 * HOUR).toISOString();
  const crossDate = intake.evaluateUnclaimed({ corrections: [base], slaConfig, now: nextDay });
  assert.equal(crossDate.audit.length, 2);

  const newAttempt = intake.evaluateUnclaimed({ corrections: [{ ...base, attempt: 2 }], slaConfig, now: nextDay });
  assert.equal(newAttempt.audit.length, 2);
  assert.equal(newAttempt.audit.every((item) => item.attempt === 2), true);

  const newRuleConfig: SlaConfig = {
    projects: { 'proj-a': { reminderAfterHours: 6, escalationAfterHours: 24 } },
  };
  const newRule = intake.evaluateUnclaimed({ corrections: [{ ...base, attempt: 2 }], slaConfig: newRuleConfig, now: nextDay });
  assert.equal(newRule.audit.length, 2);
  assert.equal(newRule.audit.every((item) => item.rule === '6/24'), true);

  assert.equal(intake.auditRecords().length, 8);
  assert.equal(new Set(intake.auditRecords().map((item) => JSON.stringify([
    item.correctionId, item.action, item.date,
    item.attempt === undefined ? '' : String(item.attempt),
    item.rule ?? '',
  ]))).size, 8);
});

test('corrections 非数组受控 CORRECTION_INPUT_INVALID，不迭代不登记', () => {
  const intake = createCorrectionIntake({ enabled: () => true });
  const iterableTrap = {
    [Symbol.iterator]() { throw new Error('must not iterate'); },
  } as unknown as UnclaimedCorrectionInput[];
  for (const bad of [undefined, null, 'corr-1', 42, {}, iterableTrap]) {
    assert.throws(
      () => intake.evaluateUnclaimed({ corrections: bad as unknown as UnclaimedCorrectionInput[], slaConfig, now: NOW }),
      code('CORRECTION_INPUT_INVALID'),
    );
  }
  assert.equal(intake.auditRecords().length, 0);
  assert.deepEqual(intake.attemptsOf('corr-1'), []);
  assert.throws(
    () => intake.registerCorrections('corr-1' as unknown as UnclaimedCorrectionInput[]),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.throws(
    () => evaluateUnclaimedCorrections({ corrections: iterableTrap, slaConfig, now: NOW, enabled: true }),
    code('CORRECTION_INPUT_INVALID'),
  );
});
