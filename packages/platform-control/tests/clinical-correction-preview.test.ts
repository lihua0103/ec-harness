// EL-11 纠错预览/确认/幂等/冲突/脱敏：授权操作者先预览后确认；模型/插件/跨项目/无权限被拒；
// 缺原因码或证据摘要被拒；多工件无法唯一对应返回 PENDING_VERIFICATION；确认才落 CORRECTED 与回执；
// 幂等键重放返回同一回执不新增；目标版本变化按 CORRECTION_CONFLICT 拒绝；审计留痕脱敏。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  CLINICAL_CORRECTION_FLAG,
  clinicalCorrectionV1Enabled,
  createCorrectionPreview,
  createCorrectionPreviewLedger,
  type CorrectionChangeInput,
  type CorrectionOperator,
  type CorrectionTargetInput,
} from '../src/learning/correction-preview.js';

const SHA = 'a'.repeat(64);
const EVIDENCE = 'b'.repeat(64);
const NOW = '2026-12-22T10:30:00.000Z';

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

function operator(patch: Partial<CorrectionOperator> = {}): CorrectionOperator {
  return { kind: 'operator', actorId: 'user:syn-001', projectId: 'proj-syn-1', authorized: true, ...patch };
}

function target(patch: Partial<CorrectionTargetInput> = {}): CorrectionTargetInput {
  return {
    projectId: 'proj-syn-1',
    planVersion: 'plan-2.1',
    edcVersion: 'edc-3.0',
    visitId: 'V1',
    formId: 'F1',
    fieldName: 'AGE',
    condition: 'AGE >= 18',
    artifacts: [{ artifactId: 'art-form-f1', sha256: SHA, revision: 3 }],
    ...patch,
  };
}

/** 合成夹具：含受试者原值、研究者姓名、自由文本、绝对路径与令牌，用于验证脱敏。 */
const sensitiveChange = {
  before: 'SUBJ-ORIGINAL-0001',
  after: 'SUBJ-ORIGINAL-0002',
  subjectId: 'SUBJ-ORIGINAL-0001',
  centerId: 'CENTER-RAW-09',
  investigatorName: '研究者合成姓名',
  freeText: '自由文本原文不得落盘',
  filePath: 'C:\\secret\\subject.xlsx',
  otherPath: 'D:\\secret\\subject.xlsx',
  sessionToken: 'sk-secret-token-123456',
} as unknown as CorrectionChangeInput;

function makeLedger(enabled = true) {
  return createCorrectionPreviewLedger({ enabled: () => enabled });
}

function input(patch: Record<string, unknown> = {}) {
  return {
    operator: operator(),
    target: target(),
    change: sensitiveChange,
    reasonCode: 'MEDICAL_REVIEW',
    evidenceDigest: EVIDENCE,
    now: NOW,
    ...patch,
  } as Parameters<ReturnType<typeof makeLedger>['createCorrectionPreview']>[0];
}

test('开关 CLINICAL_CORRECTION_V1 默认关闭，关闭时拒绝新预览与确认', () => {
  assert.equal(CLINICAL_CORRECTION_FLAG, 'CLINICAL_CORRECTION_V1');
  assert.equal(clinicalCorrectionV1Enabled({}), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: '0' }), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: 'off' }), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: '1' }), true);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: 'true' }), true);
  const disabled = makeLedger(false);
  assert.throws(() => disabled.createCorrectionPreview(input()), code('CLINICAL_CORRECTION_DISABLED'));
  const saved = process.env.CLINICAL_CORRECTION_V1;
  delete process.env.CLINICAL_CORRECTION_V1;
  try {
    assert.throws(() => createCorrectionPreview(input()), code('CLINICAL_CORRECTION_DISABLED'));
  } finally {
    if (saved === undefined) delete process.env.CLINICAL_CORRECTION_V1;
    else process.env.CLINICAL_CORRECTION_V1 = saved;
  }
});

test('授权操作者预览成功：返回方案版本/访视/表单/字段/条件、脱敏前后值、原因码、目标版本与证据摘要', () => {
  const ledger = makeLedger();
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  assert.equal(preview.state, 'PREVIEW');
  assert.notEqual(preview.state, 'CORRECTED');
  assert.equal(preview.planVersion, 'plan-2.1');
  assert.equal(preview.edcVersion, 'edc-3.0');
  assert.equal(preview.visitId, 'V1');
  assert.equal(preview.formId, 'F1');
  assert.equal(preview.fieldName, 'AGE');
  assert.equal(preview.condition, 'AGE >= 18');
  assert.equal(preview.reasonCode, 'MEDICAL_REVIEW');
  assert.equal(preview.targetRevision, 3);
  assert.equal(preview.artifactSha256, SHA);
  assert.equal(preview.evidenceDigest, EVIDENCE);
  assert.equal(preview.operator, 'user:syn-001');
  assert.deepEqual(preview.before, { type: 'string', display: 'REDACTED' });
  assert.deepEqual(preview.after, { type: 'string', display: 'REDACTED' });
  assert.equal(preview.createdAt, NOW);
  assert.equal(ledger.listCorrections().length, 0);
});

test('无权限、模型/插件身份与跨项目目标被拒', () => {
  const ledger = makeLedger();
  assert.throws(
    () => ledger.createCorrectionPreview(input({ operator: operator({ authorized: false }) })),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ operator: operator({ kind: 'model' }) })),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ operator: operator({ kind: 'plugin' }) })),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ operator: operator({ projectId: 'proj-other' }) })),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ operator: operator({ projectId: undefined }) })),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
});

test('缺原因码或证据摘要被拒，未知原因码被拒', () => {
  const ledger = makeLedger();
  assert.throws(
    () => ledger.createCorrectionPreview(input({ reasonCode: undefined })),
    code('DECISION_EVIDENCE_INVALID'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ reasonCode: '' })),
    code('DECISION_EVIDENCE_INVALID'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ reasonCode: 'NOT_A_REASON' })),
    code('DECISION_EVIDENCE_INVALID'),
  );
  for (const evidenceDigest of [undefined, '', 'not-a-sha']) {
    assert.throws(
      () => ledger.createCorrectionPreview(input({ evidenceDigest })),
      code('DECISION_EVIDENCE_INVALID'),
    );
  }
});

test('多工件无法唯一对应返回 PENDING_VERIFICATION，禁止按顺序/名称猜测；显式唯一命中才可预览', () => {
  const ledger = makeLedger();
  const artifacts = [
    { artifactId: 'art-a', sha256: '1'.repeat(64), revision: 1 },
    { artifactId: 'art-b', sha256: '2'.repeat(64), revision: 2 },
  ];
  const ambiguous = ledger.createCorrectionPreview(input({ target: target({ artifacts }) }));
  assert.equal(ambiguous.status, 'PENDING_VERIFICATION');
  if (ambiguous.status !== 'PENDING_VERIFICATION') return;
  assert.equal(ambiguous.code, 'PENDING_VERIFICATION');
  assert.equal(ambiguous.candidateCount, 2);
  assert.deepEqual(ambiguous.candidates, ['art-a', 'art-b']);
  assert.equal(ledger.listCorrections().length, 0);

  const noMatch = ledger.createCorrectionPreview(input({
    target: target({ artifacts, selectedArtifactId: 'art-missing' }),
  }));
  assert.equal(noMatch.status, 'PENDING_VERIFICATION');

  const unique = ledger.createCorrectionPreview(input({
    target: target({ artifacts, selectedArtifactId: 'art-b' }),
  }));
  assert.equal(unique.status, 'READY');
  if (unique.status !== 'READY') return;
  assert.equal(unique.artifactId, 'art-b');
  assert.equal(unique.targetRevision, 2);
  assert.equal(unique.artifactSha256, '2'.repeat(64));

  const duplicateId = ledger.createCorrectionPreview(input({
    target: target({ artifacts: [artifacts[0], { ...artifacts[0], revision: 9 }], selectedArtifactId: 'art-a' }),
  }));
  assert.equal(duplicateId.status, 'PENDING_VERIFICATION');
});

test('确认后才落一条 CORRECTED 与 DecisionEvidence 引用及回执；效果视图标「操作已确认、未证明改善」', () => {
  const ledger = makeLedger();
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  const result = ledger.confirmCorrection({
    previewId: preview.previewId,
    operator: operator(),
    idempotencyKey: 'idem-confirm-1',
    now: '2026-12-22T11:00:00.000Z',
  });
  assert.equal(result.previewId, preview.previewId);
  assert.equal(result.state, 'CORRECTED');
  assert.equal(result.effect, 'NOT_PROVEN');
  assert.equal(result.effectLabel, '操作已确认、未证明改善');
  assert.equal(result.duplicate, false);
  assert.match(result.correctionId, /^corr-/);
  assert.match(result.receiptId, /^corr-receipt-/);
  assert.match(result.decisionEvidenceRef, /^decision-evidence:/);
  assert.equal(ledger.listCorrections().length, 1);
  assert.equal(ledger.listReceipts().length, 1);
  assert.equal(ledger.getPreview(preview.previewId)?.state, 'PREVIEW');
  const record = ledger.getCorrection(result.correctionId);
  assert.equal(record?.state, 'CORRECTED');
  assert.equal(record?.decisionEvidenceRef, result.decisionEvidenceRef);
  assert.equal(record?.before.display, 'REDACTED');
  const rows = ledger.effectView();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.correctionId, result.correctionId);
  assert.equal(rows[0]?.effect, 'NOT_PROVEN');
  assert.equal(rows[0]?.effectNotProven, true);
  assert.equal(rows[0]?.provesOperationOnly, true);
  assert.equal(rows[0]?.effectLabel, '操作已确认、未证明改善');
  assert.equal(rows[0]?.receiptId, result.receiptId);
});

test('同一幂等键重放返回同一回执不新增；同键不同预览按 IDEMPOTENCY_KEY_REUSED 拒绝', () => {
  const ledger = makeLedger();
  const p1 = ledger.createCorrectionPreview(input());
  const p2 = ledger.createCorrectionPreview(input({ change: { before: 1, after: 2 } }));
  assert.equal(p1.status, 'READY');
  assert.equal(p2.status, 'READY');
  if (p1.status !== 'READY' || p2.status !== 'READY') return;
  const first = ledger.confirmCorrection({
    previewId: p1.previewId, operator: operator(), idempotencyKey: 'idem-replay', now: NOW,
  });
  const replay = ledger.confirmCorrection({
    previewId: p1.previewId, operator: operator(), idempotencyKey: 'idem-replay', now: '2026-12-23T00:00:00.000Z',
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.receiptId, first.receiptId);
  assert.equal(replay.correctionId, first.correctionId);
  assert.equal(replay.createdAt, first.createdAt);
  assert.equal(ledger.listCorrections().length, 1);
  assert.equal(ledger.listReceipts().length, 1);
  assert.equal(ledger.auditRecords().filter((record) => record.action === 'correction.confirmed').length, 1);
  assert.throws(
    () => ledger.confirmCorrection({ previewId: p2.previewId, operator: operator(), idempotencyKey: 'idem-replay', now: NOW }),
    code('IDEMPOTENCY_KEY_REUSED'),
  );
  // 同一预览换幂等键重复确认按 CORRECTION_CONFLICT 拒绝，需重新预览。
  assert.throws(
    () => ledger.confirmCorrection({ previewId: p1.previewId, operator: operator(), idempotencyKey: 'idem-other', now: NOW }),
    code('CORRECTION_CONFLICT'),
  );
  assert.equal(ledger.listCorrections().length, 1);
});

test('预览后目标版本变化则确认失败 CORRECTION_CONFLICT 并要求重新预览；重新预览后可确认', () => {
  const ledger = makeLedger();
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  ledger.setTargetVersion({
    projectId: 'proj-syn-1', planVersion: 'plan-2.1', edcVersion: 'edc-3.0',
    visitId: 'V1', formId: 'F1', fieldName: 'AGE', artifactId: 'art-form-f1',
  }, { revision: 4, artifactSha256: 'c'.repeat(64) });
  assert.throws(
    () => ledger.confirmCorrection({
      previewId: preview.previewId, operator: operator(), idempotencyKey: 'idem-stale', now: NOW,
    }),
    code('CORRECTION_CONFLICT'),
  );
  assert.equal(ledger.listCorrections().length, 0);
  const renewed = ledger.createCorrectionPreview(input({
    target: target({ artifacts: [{ artifactId: 'art-form-f1', sha256: 'c'.repeat(64), revision: 4 }] }),
  }));
  assert.equal(renewed.status, 'READY');
  if (renewed.status !== 'READY') return;
  assert.equal(renewed.targetRevision, 4);
  const confirmed = ledger.confirmCorrection({
    previewId: renewed.previewId, operator: operator(), idempotencyKey: 'idem-renewed', now: NOW,
  });
  assert.equal(confirmed.state, 'CORRECTED');
  assert.equal(ledger.listCorrections().length, 1);
});

test('确认也要求授权操作者；未知预览被拒；预览不落纠错记录', () => {
  const ledger = makeLedger();
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  assert.throws(
    () => ledger.confirmCorrection({
      previewId: preview.previewId, operator: operator({ authorized: false }), idempotencyKey: 'idem-x', now: NOW,
    }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.confirmCorrection({
      previewId: preview.previewId, operator: operator({ kind: 'model' }), idempotencyKey: 'idem-x', now: NOW,
    }),
    code('CORRECTION_SCOPE_ACCESS_DENIED'),
  );
  assert.throws(
    () => ledger.confirmCorrection({ previewId: 'corr-preview-missing', operator: operator(), idempotencyKey: 'idem-y', now: NOW }),
    code('CORRECTION_PREVIEW_NOT_FOUND'),
  );
  const ambiguous = ledger.createCorrectionPreview(input({
    target: target({ artifacts: [
      { artifactId: 'a1', sha256: '1'.repeat(64), revision: 1 },
      { artifactId: 'a2', sha256: '2'.repeat(64), revision: 1 },
    ] }),
  }));
  assert.equal(ambiguous.status, 'PENDING_VERIFICATION');
  assert.equal(ledger.listCorrections().length, 0);
});

test('审计留痕脱敏：无原文/受试者/研究者/路径/令牌，只保留允许字段与截断到日的日期', () => {
  const ledger = makeLedger();
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  const confirmed = ledger.confirmCorrection({
    previewId: preview.previewId, operator: operator(), idempotencyKey: 'idem-audit', now: '2026-12-22T23:59:59.000Z',
  });
  const audits = ledger.auditRecords();
  assert.equal(audits.length, 2);
  assert.deepEqual(audits.map((record) => record.action), ['correction.previewed', 'correction.confirmed']);
  const allowedKeys = new Set([
    'action', 'project', 'edc', 'visit', 'form', 'field', 'before', 'after', 'reasonCode',
    'artifactSha256', 'operator', 'targetRevision', 'date', 'previewId', 'correctionId', 'receiptId',
  ]);
  for (const record of audits) {
    for (const key of Object.keys(record)) assert.ok(allowedKeys.has(key), `unexpected audit key ${key}`);
    assert.equal(record.project, 'proj-syn-1');
    assert.equal(record.edc, 'edc-3.0');
    assert.equal(record.visit, 'V1');
    assert.equal(record.form, 'F1');
    assert.equal(record.field, 'AGE');
    assert.equal(record.before, 'string:REDACTED');
    assert.equal(record.after, 'string:REDACTED');
    assert.equal(record.reasonCode, 'MEDICAL_REVIEW');
    assert.equal(record.artifactSha256, SHA);
    assert.equal(record.operator, 'user:syn-001');
    assert.equal(record.targetRevision, 3);
    assert.match(record.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(record.date, '2026-12-22');
  }
  assert.equal(audits[1]?.correctionId, confirmed.correctionId);
  assert.equal(audits[1]?.receiptId, confirmed.receiptId);
  const serialized = JSON.stringify(audits);
  for (const forbidden of [
    'SUBJ-ORIGINAL-0001', 'SUBJ-ORIGINAL-0002', 'SUBJ-ORIGINAL', 'CENTER-RAW-09', '研究者合成姓名',
    '自由文本原文不得落盘', 'C:\\', 'D:\\', 'sk-secret-token', 'secret', 'subject.xlsx',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `audit leaked ${forbidden}`);
  }
  const recordSerialized = JSON.stringify(ledger.listCorrections());
  for (const forbidden of ['SUBJ-ORIGINAL', '研究者合成姓名', 'C:\\', 'D:\\', 'sk-secret-token']) {
    assert.equal(recordSerialized.includes(forbidden), false, `record leaked ${forbidden}`);
  }
  const previewSerialized = JSON.stringify(preview);
  for (const forbidden of ['SUBJ-ORIGINAL', '研究者合成姓名', 'C:\\', 'D:\\', 'sk-secret-token']) {
    assert.equal(previewSerialized.includes(forbidden), false, `preview leaked ${forbidden}`);
  }
});

test('路径样式目标字段与非法输入被拒', () => {
  const ledger = makeLedger();
  assert.throws(
    () => ledger.createCorrectionPreview(input({ target: target({ visitId: 'C:\\secret\\visit' }) })),
    code('CORRECTION_INPUT_INVALID'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ target: target({ artifacts: [] }) })),
    code('CORRECTION_ARTIFACT_UNRESOLVED'),
  );
  assert.throws(
    () => ledger.createCorrectionPreview(input({ change: { before: 1 } as unknown as CorrectionChangeInput })),
    code('CORRECTION_INPUT_INVALID'),
  );
});

test('DecisionEvidence 引用可由注入回调提供并在回执与效果视图一致', () => {
  const ledger = createCorrectionPreviewLedger({
    enabled: () => true,
    recordDecisionEvidence: () => ({ evidenceId: 'ev-syn-009' }),
  });
  const preview = ledger.createCorrectionPreview(input());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  const result = ledger.confirmCorrection({
    previewId: preview.previewId, operator: operator(), idempotencyKey: 'idem-ev', now: NOW,
  });
  assert.equal(result.decisionEvidenceRef, 'ev-syn-009');
  assert.equal(ledger.effectView()[0]?.decisionEvidenceRef, 'ev-syn-009');
  assert.equal(ledger.getCorrection(result.correctionId)?.decisionEvidenceRef, 'ev-syn-009');
});
