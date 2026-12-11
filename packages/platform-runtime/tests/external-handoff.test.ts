import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHandoff,
  recordHandoffStage,
  verifyReturn,
  handoffReconciliation,
  ExternalHandoffError,
  HandoffRecord,
  HandoffStage,
} from '../src/delivery/index.js';

const init = {
  handoffId: 'ho-1',
  workId: 'work-9',
  counterpart: 'partner-hospital',
  artifactDigest: 'sha256:aaaa1111',
  at: '2026-01-01T08:00:00Z',
  evidenceRef: 'export-batch-1.csv',
};

/** 从 GENERATED 依次推进到指定阶段，全部使用阶段名对应的留痕时间。 */
const advanceTo = (stages: readonly HandoffStage[]): HandoffRecord => {
  let record = createHandoff(init);
  for (const stage of stages) {
    record = recordHandoffStage(record, stage, { at: `2026-01-02T0${stages.indexOf(stage)}:00:00Z`, evidenceRef: `evidence-${stage}` });
  }
  return record;
};

const failWithCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => error instanceof ExternalHandoffError && error.code === code, `期望 ${code}`);
};

test('创建交接只落 GENERATED 阶段，mode 为受控手工导入导出', () => {
  const record = createHandoff(init);
  assert.equal(record.handoffId, 'ho-1');
  assert.equal(record.workId, 'work-9');
  assert.equal(record.counterpart, 'partner-hospital');
  assert.equal(record.artifactDigest, 'sha256:aaaa1111');
  assert.equal(record.mode, 'manual-import-export');
  assert.deepEqual(Object.keys(record.stages), ['GENERATED']);
  assert.equal(record.stages.GENERATED?.at, init.at);
  assert.equal(record.stages.GENERATED?.evidenceRef, init.evidenceRef);
});

test('创建交接必填项为空抛 EXTERNAL_HANDOFF_INPUT_INVALID', () => {
  failWithCode(() => createHandoff({ ...init, handoffId: '' }), 'EXTERNAL_HANDOFF_INPUT_INVALID');
  failWithCode(() => createHandoff({ ...init, evidenceRef: '   ' }), 'EXTERNAL_HANDOFF_INPUT_INVALID');
});

test('按固定顺序推进到五阶段，阶段键保持固定顺序', () => {
  const record = advanceTo(['SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED']);
  assert.deepEqual(Object.keys(record.stages), ['GENERATED', 'SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED']);
  assert.equal(verifyReturn(record, { artifactDigest: init.artifactDigest }).ok, true);
});

test('跳阶段推进抛 EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER', () => {
  const generated = createHandoff(init);
  failWithCode(
    () => recordHandoffStage(generated, 'RECEIVED', { at: '2026-01-03T00:00:00Z', evidenceRef: 'evidence-received' }),
    'EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER',
  );
  failWithCode(
    () => recordHandoffStage(generated, 'RETURN_VERIFIED', { at: '2026-01-06T00:00:00Z', evidenceRef: 'evidence-return' }),
    'EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER',
  );
});

test('同一阶段重复记录：证据完全相同幂等返回原记录，证据不同抛错', () => {
  const sent = recordHandoffStage(createHandoff(init), 'SENT', { at: '2026-01-02T01:00:00Z', evidenceRef: 'evidence-SENT' });
  const evidence = { at: '2026-01-02T01:00:00Z', evidenceRef: 'evidence-SENT' };
  const again = recordHandoffStage(sent, 'SENT', evidence);
  assert.equal(again, sent);
  failWithCode(
    () => recordHandoffStage(sent, 'SENT', { ...evidence, evidenceRef: 'evidence-other' }),
    'EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH',
  );
  failWithCode(
    () => recordHandoffStage(sent, 'SENT', { ...evidence, at: '2026-01-02T05:00:00Z' }),
    'EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH',
  );
});

test('推进阶段返回新对象且不改入参', () => {
  const generated = createHandoff(init);
  const sent = recordHandoffStage(generated, 'SENT', { at: '2026-01-02T01:00:00Z', evidenceRef: 'evidence-SENT' });
  assert.notEqual(sent, generated);
  assert.deepEqual(Object.keys(generated.stages), ['GENERATED']);
  assert.deepEqual(Object.keys(sent.stages), ['GENERATED', 'SENT']);
});

test('回流核验：摘要不符与缺少回流证据两种失败', () => {
  const sent = advanceTo(['SENT']);
  const digestMismatch = verifyReturn(sent, { artifactDigest: 'sha256:other2222' });
  assert.deepEqual({ ...digestMismatch }, { ok: false, code: 'EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH' });
  const noEvidence = verifyReturn(sent, { artifactDigest: init.artifactDigest });
  assert.deepEqual({ ...noEvidence }, { ok: false, code: 'EXTERNAL_HANDOFF_RETURN_EVIDENCE_MISSING' });
});

test('对账：五阶段齐全列入 complete，已发送未接收列入 lostReceipt，其余 awaitingCounterparty', () => {
  const complete = advanceTo(['SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED']);
  const lost = recordHandoffStage(
    createHandoff({ ...init, handoffId: 'ho-lost' }),
    'SENT',
    { at: '2026-01-02T01:00:00Z', evidenceRef: 'evidence-SENT' },
  );
  const awaiting = createHandoff({ ...init, handoffId: 'ho-2' });
  const report = handoffReconciliation([complete, lost, awaiting]);
  assert.deepEqual([...report.complete], ['ho-1']);
  assert.deepEqual([...report.lostReceipt], ['ho-lost']);
  assert.deepEqual([...report.awaitingCounterparty], ['ho-2']);
});

test('返回对象已冻结：字段、阶段表与对账数组赋值或变更均抛错', () => {
  const record = createHandoff(init);
  assert.throws(() => {
    (record as { handoffId: string }).handoffId = 'ho-hacked';
  });
  assert.throws(() => {
    (record.stages as Record<string, unknown>).SENT = { at: 'x', evidenceRef: 'y' };
  });
  const report = handoffReconciliation([record]);
  assert.throws(() => {
    (report.complete as string[]).push('ho-fake');
  });
});
