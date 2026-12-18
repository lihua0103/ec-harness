/** WP-B：纠错与复核反馈信号的受控语义合同——correction / review.commented 带 payloadVersion:2
 *  与 semantics（有界 note + 不可变证据引用）；同 eventId 重发不重复入队；超界 note 入口拒绝；
 *  旧形状（无 semantics）事件仍通过；assert/parse 对 note / evidence 各有专码。
 *  用临时库的真实服务做宿主，spy 包住 store.knowledgeOutboxEnqueue 捕获入队参数。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import {
  assertKnowledgeCaseEvent,
  parseKnowledgeCaseEvent,
  KNOWLEDGE_CASE_PAYLOAD_INVALID,
  KNOWLEDGE_CASE_NOTE_INVALID,
  KNOWLEDGE_CASE_EVIDENCE_INVALID,
} from '../src/knowledge-case-payload.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { ReviewRecord, RunRecord } from '../src/store.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:wp-b-feedback', kind: 'operator' };

type Probe = {
  store: {
    db: {
      prepare(sql: string): {
        all(...params: unknown[]): unknown[];
        get(...params: unknown[]): unknown;
        run(...params: unknown[]): unknown;
      };
    };
    runGet(runId: string): RunRecord | undefined;
    knowledgeOutboxEnqueue(kind: string, eventId: string, payload: unknown, at: string): string;
  };
  captureKnowledgeSignal: (
    run: RunRecord,
    kind: KnowledgeCaptureEvent['kind'],
    eventId: string,
    semantics?: KnowledgeCaptureEvent['semantics'],
  ) => void;
  captureReviewDecision: (run: RunRecord, review: ReviewRecord) => void;
  recordCandidateProvenanceRegistered: (input: { runId: string; artifactName: string }) => void;
};

const run = {
  runId: 'run-wp-b',
  workId: null,
  workspace: { projectId: 'proj-wp-b' },
  knowledge: { pluginId: 'kn-wp-b' },
  inputDigest: 'digest-input',
} as unknown as RunRecord;

const review = (note?: string): ReviewRecord => ({
  reviewId: 'rev-wp-b',
  runId: run.runId,
  state: 'APPROVED',
  requestedBy: 'session:req',
  note,
  revision: 2,
  createdAt: '2026-12-13T00:00:00.000Z',
  updatedAt: '2026-12-13T00:00:01.000Z',
});

/** 绑定知识域的最小服务宿主（runGet 覆盖同 ORC-08 既有口径），spy 捕获全部入队参数。 */
const fixture = async (t: any) => {
  const root = await mkdtemp(join(tmpdir(), 'wp-b-feedback-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  t.after(async () => {
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  const probe = service as unknown as Probe;
  const captured: KnowledgeCaptureEvent[] = [];
  const originalEnqueue = probe.store.knowledgeOutboxEnqueue.bind(probe.store);
  probe.store.knowledgeOutboxEnqueue = (kind, eventId, payload, at) => {
    captured.push(payload as KnowledgeCaptureEvent);
    return originalEnqueue(kind, eventId, payload, at);
  };
  const originalRunGet = probe.store.runGet.bind(probe.store);
  probe.store.runGet = (runId) => (runId === run.runId ? run : originalRunGet(runId));
  const outboxCount = (messageId: string): number => {
    const row = probe.store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_capture_outbox WHERE message_id=?').get(messageId) as
      | { n: number }
      | undefined;
    return Number(row?.n ?? 0);
  };
  return { probe, captured, outboxCount };
};

const post = async (api: RunningWorkbenchApi, note: string) => {
  const response = await fetch(`${api.url}/api/runs/${run.runId}/corrections`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note }),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
};

/** HTTP 宿主版 fixture：correction 入口走真实路由（400 / 落库断言需要它）。 */
const httpFixture = async (t: any) => {
  const root = await mkdtemp(join(tmpdir(), 'wp-b-correction-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  t.after(async () => {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  const probe = service as unknown as Probe;
  const captured: KnowledgeCaptureEvent[] = [];
  const originalEnqueue = probe.store.knowledgeOutboxEnqueue.bind(probe.store);
  probe.store.knowledgeOutboxEnqueue = (kind, eventId, payload, at) => {
    captured.push(payload as KnowledgeCaptureEvent);
    return originalEnqueue(kind, eventId, payload, at);
  };
  const originalRunGet = probe.store.runGet.bind(probe.store);
  probe.store.runGet = (runId) => (runId === run.runId ? run : originalRunGet(runId));
  // R9：人工纠正入口先对 runs 行 SELECT…FOR UPDATE 加锁，桩 runGet 不落表——补插真实 runs
  // 行（NOT NULL 列照 schema-tables），runGet 桩保留供 correctionTarget 解析知识域/项目。
  probe.store.db.prepare(
    'INSERT INTO runs(run_id,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    run.runId, 'wp-b', '1.0.0', 'd', 'p', 'SUCCEEDED', 1, run.inputDigest, '{}', '{}',
    '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z',
  );
  const correctionsOf = (): Array<Record<string, unknown>> =>
    probe.store.db.prepare('SELECT * FROM run_corrections WHERE run_id=?').all(run.runId) as Array<Record<string, unknown>>;
  return { api, captured, correctionsOf };
};

test('人工纠正信号带 payloadVersion:2 与 semantics（note + correctionId 证据引用）', async (t) => {
  const { api, captured, correctionsOf } = await httpFixture(t);
  const result = await post(api, '把口径改为 2026 版');
  assert.equal(result.status, 200);
  assert.equal(correctionsOf().length, 1);
  assert.equal(captured.length, 1);
  const event = captured[0];
  assert.equal(event.kind, 'revision.manual_edited');
  assert.equal(event.payloadVersion, 2);
  assert.equal(event.semantics?.note, '把口径改为 2026 版');
  assert.equal(event.semantics?.evidence.runId, run.runId);
  assert.match(String(event.semantics?.evidence.correctionId), /^corr-/);
  assert.equal(event.eventId, `revision:${run.runId}:correction:${event.semantics?.evidence.correctionId}`);
});

test('超长 note（>2000）入口拒绝：400 且不落库、不入队', async (t) => {
  const { api, captured, correctionsOf } = await httpFixture(t);
  const result = await post(api, '长'.repeat(2001));
  assert.equal(result.status, 400);
  assert.equal(correctionsOf().length, 0);
  assert.equal(captured.length, 0);
});

test('同 eventId 重发不重复入队（幂等键一行）', async (t) => {
  const { probe, captured, outboxCount } = await fixture(t);
  const eventId = `revision:${run.runId}:correction:corr-same`;
  probe.captureKnowledgeSignal(run, 'revision.manual_edited', eventId);
  probe.captureKnowledgeSignal(run, 'revision.manual_edited', eventId);
  assert.equal(outboxCount(`kcap:revision.manual_edited:${eventId}`), 1);
  assert.equal(captured.length, 2, '两次调用都到达入队口，但落库只占一行');
});

test('旧形状事件（无 payloadVersion/semantics）仍通过 assert 并入队（兼容）', async (t) => {
  const { probe, captured } = await fixture(t);
  probe.recordCandidateProvenanceRegistered({ runId: run.runId, artifactName: 'artifact-a' });
  const emitted = captured[captured.length - 1];
  assert.equal(emitted.kind, 'revision.manual_edited');
  assert.equal(emitted.payloadVersion, undefined);
  assert.equal(emitted.semantics, undefined);
  assert.doesNotThrow(() => assertKnowledgeCaseEvent(emitted));
  assert.equal(parseKnowledgeCaseEvent(emitted)?.eventId, emitted.eventId);
});

test('review.commented 带 semantics（note + reviewId 证据引用）；qc.completed 保持旧形状', async (t) => {
  const { probe, captured } = await fixture(t);
  probe.captureReviewDecision(run, review('复核备注文本'));
  assert.deepEqual(captured.map((event) => event.kind), ['qc.completed', 'review.commented']);
  const commented = captured[1];
  assert.equal(commented.payloadVersion, 2);
  assert.equal(commented.semantics?.note, '复核备注文本');
  assert.equal(commented.semantics?.evidence.runId, run.runId);
  assert.equal(commented.semantics?.evidence.reviewId, 'rev-wp-b');
  assert.equal(captured[0].semantics, undefined, 'qc.completed 决定事件不带语义段');
  assert.equal(captured[0].payloadVersion, undefined);
});

test('assert/parse 校验界：note 专码、evidence 专码、payloadVersion 形状码', () => {
  const base = {
    eventId: 'revision:run-x:correction:corr-1',
    contributor: 'platform-control',
    projectionVersion: 'l01-case/1',
    kind: 'revision.manual_edited' as const,
    runId: 'run-x',
    pluginId: 'kn-x',
  };
  const withSemantics = (semantics: unknown, payloadVersion: number | undefined = 2) =>
    ({ ...base, ...(payloadVersion !== undefined ? { payloadVersion } : {}), semantics });

  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: '', evidence: { runId: 'run-x' } })),
    (error: Error) => error.message === KNOWLEDGE_CASE_NOTE_INVALID, '空 note');
  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: '   ', evidence: { runId: 'run-x' } })),
    (error: Error) => error.message === KNOWLEDGE_CASE_NOTE_INVALID, '空白 note');
  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: '界'.repeat(2001), evidence: { runId: 'run-x' } })),
    (error: Error) => error.message === KNOWLEDGE_CASE_NOTE_INVALID, '超 2000 note');
  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: '界'.repeat(2000), evidence: { runId: 'run-y' } })),
    (error: Error) => error.message === KNOWLEDGE_CASE_EVIDENCE_INVALID, 'evidence.runId 与顶层不一致');
  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: 'n', evidence: { runId: 'run-x', reviewId: '含 空白' } })),
    (error: Error) => error.message === KNOWLEDGE_CASE_EVIDENCE_INVALID, 'evidence 引用越界形态');
  assert.throws(() => assertKnowledgeCaseEvent(withSemantics({ note: 'n', evidence: { runId: 'run-x' } }, 3)),
    (error: Error) => error.message === KNOWLEDGE_CASE_PAYLOAD_INVALID, 'payloadVersion 非 2');
  const bounded = withSemantics({ note: '界'.repeat(2000), evidence: { runId: 'run-x' } });
  assert.doesNotThrow(() => assertKnowledgeCaseEvent(bounded), '界内 note（恰 2000）通过');
  assert.equal(parseKnowledgeCaseEvent(bounded)?.semantics?.note, '界'.repeat(2000), 'parse 保留 semantics 段');
});
