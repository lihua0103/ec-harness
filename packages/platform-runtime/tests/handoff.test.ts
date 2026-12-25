import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HANDOFF_SCHEMA,
  assertHandoffAcceptable,
  contentDigestOf,
  inspectHandoff,
  isReviewCurrent,
  parseHandoff,
  sealHandoff,
} from '../src/handoff/index.js';
import { HandoffError } from '../src/handoff/index.js';
import type { HandoffRunRef, HandoffSealFields } from '../src/handoff/index.js';

const code = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof HandoffError && error.code === expected);
};

const runRef = (): HandoffRunRef => ({ runId: 'run-1', launchId: 'launch-1', fencingToken: 3 });

const draftFields = (): HandoffSealFields => ({
  handoffId: 'handoff-1',
  kind: 'draft',
  fromStepId: 'step-draft',
  toStepId: 'step-review',
  sourceRevision: 7,
  issuedAt: '2026-12-09T08:00:00.000Z',
  runRef: runRef(),
});

const reviewFields = (): HandoffSealFields => ({
  handoffId: 'handoff-review-1',
  kind: 'review',
  fromStepId: 'step-review',
  toStepId: 'step-control',
  sourceRevision: 7,
  issuedAt: '2026-12-09T08:05:00.000Z',
  runRef: runRef(),
});

test('a sealed handoff round-trips through serialization and validates independently', () => {
  const content = { verdict: 'approve', findings: ['剂量偏低', '缺少肝功能复核'], score: { total: 9 } };
  const sealed = sealHandoff(draftFields(), content);
  assert.equal(sealed.schema, HANDOFF_SCHEMA);
  assert.equal(sealed.contentDigest, contentDigestOf(content));
  assert.match(sealed.contentDigest, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(sealed));
  assert.ok(Object.isFrozen(sealed.content));
  const parsed = parseHandoff(JSON.parse(JSON.stringify(sealed)));
  assert.equal(parsed.contentDigest, contentDigestOf(content));
  assert.deepEqual(parsed.content, content);
  assert.equal(parsed.sourceRevision, 7);
  assert.deepEqual(parsed.runRef, { runId: 'run-1', launchId: 'launch-1', fencingToken: 3 });
  assert.ok(Object.isFrozen(parsed.content));
});

test('hand-edited content fails digest recomputation', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const tampered: Record<string, unknown> = JSON.parse(JSON.stringify(sealed));
  tampered['content'] = { verdict: 'reject' };
  code(() => parseHandoff(tampered), 'HANDOFF_DIGEST_MISMATCH');
});

test('unknown or missing keys are rejected by the closed envelope', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const withExtra: Record<string, unknown> = JSON.parse(JSON.stringify(sealed));
  withExtra['note'] = '本轮对话里主笔口头补充了结论';
  code(() => parseHandoff(withExtra), 'HANDOFF_INVALID');
  const withoutKind = { ...sealed, kind: undefined };
  code(() => parseHandoff(JSON.parse(JSON.stringify(withoutKind))), 'HANDOFF_INVALID');
});

test('pure conversation text or a bare list is not structured handoff content', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const conversation: Record<string, unknown> = JSON.parse(JSON.stringify(sealed));
  conversation['content'] = '请按上一轮对话的口径继续处理，不要生成结构化结论';
  code(() => parseHandoff(conversation), 'HANDOFF_CONTENT_NOT_STRUCTURED');
  const listed: Record<string, unknown> = JSON.parse(JSON.stringify(sealed));
  listed['content'] = ['结论一', '结论二'];
  code(() => parseHandoff(listed), 'HANDOFF_CONTENT_NOT_STRUCTURED');
});

test('a foreign schema version is rejected at parse time', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const foreign: Record<string, unknown> = JSON.parse(JSON.stringify(sealed));
  foreign['schema'] = 'dsh.handoff/2';
  code(() => parseHandoff(foreign), 'HANDOFF_INVALID');
});

test('a handoff at the current revision with the expected schema is accepted', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  assert.deepEqual(inspectHandoff(sealed, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 }), { accepted: true });
});

test('a foreign-schema handoff is rejected with a full record', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const foreign = { ...sealed, schema: 'dsh.handoff/2' };
  const inspection = inspectHandoff(foreign, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 });
  assert.deepEqual(inspection, {
    accepted: false,
    reason: 'HANDOFF_SCHEMA_MISMATCH',
    handoffId: 'handoff-1',
    sourceRevision: 7,
    currentRevision: 7,
  });
});

test('a handoff issued against an older revision is stale and rejected with a full record', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const stale = { ...sealed, sourceRevision: 6 };
  const inspection = inspectHandoff(stale, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 });
  assert.deepEqual(inspection, {
    accepted: false,
    reason: 'HANDOFF_SOURCE_REVISION_STALE',
    handoffId: 'handoff-1',
    sourceRevision: 6,
    currentRevision: 7,
  });
});

test('a handoff issued against a newer revision is ahead and rejected with a full record', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  const ahead = { ...sealed, sourceRevision: 8 };
  const inspection = inspectHandoff(ahead, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 });
  assert.deepEqual(inspection, {
    accepted: false,
    reason: 'HANDOFF_SOURCE_REVISION_AHEAD',
    handoffId: 'handoff-1',
    sourceRevision: 8,
    currentRevision: 7,
  });
  code(() => assertHandoffAcceptable(ahead, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 }), 'HANDOFF_SOURCE_REVISION_AHEAD');
});

test('assertHandoffAcceptable raises the rejection reason as an error code', () => {
  const sealed = sealHandoff(draftFields(), { verdict: 'approve' });
  assertHandoffAcceptable(sealed, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 });
  const stale = { ...sealed, sourceRevision: 6 };
  code(() => assertHandoffAcceptable(stale, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 }), 'HANDOFF_SOURCE_REVISION_STALE');
  const foreign = { ...sealed, schema: 'dsh.handoff/2' };
  code(() => assertHandoffAcceptable(foreign, { expectedSchema: HANDOFF_SCHEMA, currentRevision: 7 }), 'HANDOFF_SCHEMA_MISMATCH');
});

test('a review conclusion is bound to the candidate revision it reviewed', () => {
  const review = sealHandoff(reviewFields(), { conclusion: 'approve', riskNotes: ['无新增风险'] });
  assert.deepEqual(isReviewCurrent(review, { candidateRevision: 7 }), { current: true });
  assert.deepEqual(isReviewCurrent(review, { candidateRevision: 8 }), {
    current: false,
    reason: 'REVIEW_CONCLUSION_STALE',
    sourceRevision: 7,
    candidateRevision: 8,
  });
});

test('a review conclusion from a non-review handoff is invalid input', () => {
  const draft = sealHandoff(draftFields(), { verdict: 'approve' });
  code(() => isReviewCurrent(draft, { candidateRevision: 7 }), 'HANDOFF_INVALID');
});
