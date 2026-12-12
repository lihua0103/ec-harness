/** LearningCaseSourceEvent['kind'] 与控制面 6 类学习个案信号一致：
 *  控制面 run.failed / run.unknown / qc.completed / decision.approved / revision.manual_edited / review.commented
 *  全部可解析；知识侧既有 program.revised / business.clarified / run.succeeded 保持可解析；未知 kind 拒绝。
 *  开案时 run.unknown 归并为 run.failed（与控制面投影同一语义），新增 3 类原样保留、不归并。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLearningCaseSourceEvent } from '../src/learning.ts';
import { dispatchLearningSignal } from '../src/learning/learning-signal-dispatch.ts';

const sourceEvent = (kind: string) => ({
  eventId: 'e-1',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind,
  runId: 'run-1',
});

// 控制面 6 类 + 知识侧既有的 3 类。
const ACCEPTED = [
  'run.failed',
  'run.unknown',
  'qc.completed',
  'decision.approved',
  'revision.manual_edited',
  'review.commented',
  'program.revised',
  'business.clarified',
  'run.succeeded',
];

test('控制面 6 类与既有 3 类 kind 全部被接受', () => {
  for (const kind of ACCEPTED) {
    assert.equal(parseLearningCaseSourceEvent(sourceEvent(kind)).kind, kind);
  }
});

test('未知 kind 被拒绝', () => {
  for (const kind of ['run.cancelled', 'decision.rejected', '']) {
    assert.throws(() => parseLearningCaseSourceEvent(sourceEvent(kind)), /LEARNING_CASE_SOURCE_INVALID/);
  }
});

test('run.unknown 归并为 run.failed，新 3 类不被归并', () => {
  const inserted: Array<{ sourceEvent: { kind: string } }> = [];
  const port = {
    findByKey: () => undefined,
    insertCase: (record: { sourceEvent: { kind: string } }) => inserted.push(record),
  };
  dispatchLearningSignal({
    kind: 'run.unknown',
    payload: { eventId: 'e-2', contributor: 'platform-control', projectionVersion: 'l01-case/1', runId: 'run-2' },
    context: { pluginId: 'dm-dvp' },
    port,
  });
  assert.equal(inserted[0]?.sourceEvent.kind, 'run.failed');
  for (const kind of ['decision.approved', 'revision.manual_edited', 'review.commented']) {
    assert.equal(parseLearningCaseSourceEvent(sourceEvent(kind)).kind, kind);
  }
});
