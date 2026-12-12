/** ORC-08：学习个案信号类型扩到 6 类；解析严格，映射只折叠 run.unknown。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertKnowledgeCaseEvent,
  KNOWLEDGE_CASE_PAYLOAD_INVALID,
  parseKnowledgeCaseEvent,
  projectKnowledgeCaseKind,
} from '../src/knowledge-case-payload.js';
import type { KnowledgeCaseKind } from '../src/knowledge-case-payload.js';

const KINDS = [
  'run.failed', 'run.unknown', 'qc.completed',
  'decision.approved', 'revision.manual_edited', 'review.commented',
] as const satisfies readonly KnowledgeCaseKind[];

const base = (kind: string) => ({
  eventId: 'evt-1',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind,
  runId: 'run-1',
  pluginId: 'plugin-1',
});

test('6 类信号都通过严格解析', () => {
  for (const kind of KINDS) {
    const parsed = parseKnowledgeCaseEvent(base(kind));
    assert.ok(parsed, kind);
    assert.equal(parsed.kind, kind);
  }
});

test('未知 kind 拒绝：解析返回 undefined，断言抛固定错误码', () => {
  for (const kind of ['run.succeeded', 'decision.rejected', 'review.comment']) {
    assert.equal(parseKnowledgeCaseEvent(base(kind)), undefined, kind);
    assert.throws(() => assertKnowledgeCaseEvent(base(kind)), new RegExp(KNOWLEDGE_CASE_PAYLOAD_INVALID), kind);
  }
});

test('映射：run.unknown 折叠为 run.failed，其余 5 类原样透传', () => {
  assert.equal(projectKnowledgeCaseKind('run.unknown'), 'run.failed');
  for (const kind of KINDS) {
    if (kind === 'run.unknown') continue;
    assert.equal(projectKnowledgeCaseKind(kind), kind);
  }
});
