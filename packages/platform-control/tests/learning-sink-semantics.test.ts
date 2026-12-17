/** WP-B：学习个案 sink 来源事件白名单透传的函数合同——v2 事件透传 semantics 与
 *  artifactDigest；v1 事件输出键集合与既有构造逐键一致（行为不变）；额外未知键
 *  不透传（pluginId / projectId 经 context 随行，不进来源事件体）。纯函数直测，
 *  不起服务。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { KnowledgeCaptureEvent } from '../src/service.js';
import { toLearningCaseSourceEvent } from '../src/learning/case-source-event.js';

const v2Event: KnowledgeCaptureEvent = {
  eventId: 'evt-wp-b-002',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'qc.completed',
  runId: 'run-wp-b',
  pluginId: 'ec-platform-knowledge',
  projectId: 'proj-1',
  inputDigest: 'a'.repeat(64),
  artifactDigest: 'art-wp-b',
  payloadVersion: 2,
  semantics: {
    note: '复核口径确认',
    evidence: { runId: 'run-wp-b', reviewId: 'rev-1', artifactDigest: 'art-wp-b' },
  },
};

test('v2 事件透传 artifactDigest、payloadVersion 与 semantics', () => {
  const sourceEvent = toLearningCaseSourceEvent(v2Event);
  assert.equal(sourceEvent.artifactDigest, 'art-wp-b');
  assert.equal(sourceEvent.payloadVersion, 2);
  assert.deepEqual(sourceEvent.semantics, v2Event.semantics);
});

test('v1 事件输出键集合与既有构造逐键一致', () => {
  // 有 inputDigest 的 v1 事件：既有构造输出 eventId/contributor/projectionVersion/kind/runId/inputDigest。
  const withDigest = toLearningCaseSourceEvent({
    ...v2Event,
    artifactDigest: undefined,
    payloadVersion: undefined,
    semantics: undefined,
  });
  assert.deepEqual(
    Object.keys(withDigest).sort(),
    ['contributor', 'eventId', 'inputDigest', 'kind', 'projectionVersion', 'runId'],
  );
  // 无 inputDigest 的 v1 事件：不产出空键。
  const bare = toLearningCaseSourceEvent({
    eventId: 'evt-wp-b-001',
    contributor: 'platform-control',
    projectionVersion: 'l01-case/1',
    kind: 'run.failed',
    runId: 'run-wp-b',
    pluginId: 'ec-platform-knowledge',
  });
  assert.deepEqual(
    Object.keys(bare).sort(),
    ['contributor', 'eventId', 'kind', 'projectionVersion', 'runId'],
  );
});

test('run.unknown 仍投影为 run.failed（既有 sink 行为不变）', () => {
  const projected = toLearningCaseSourceEvent({ ...v2Event, kind: 'run.unknown' });
  assert.equal(projected.kind, 'run.failed');
});

test('额外未知键不透传（pluginId / projectId 等不进来源事件体）', () => {
  const noisy = { ...v2Event, pluginId: 'ec-platform-knowledge', projectId: 'proj-1', sneakyKey: 'nope' } as unknown;
  const sourceEvent = toLearningCaseSourceEvent(noisy as KnowledgeCaptureEvent);
  assert.equal('sneakyKey' in sourceEvent, false);
  assert.equal('pluginId' in sourceEvent, false);
  assert.equal('projectId' in sourceEvent, false);
});
