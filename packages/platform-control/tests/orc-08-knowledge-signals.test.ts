/** ORC-08 第二步：决定 / 复核意见类学习个案信号写入。
 *  用临时库的真实服务做宿主（不连真实项目库），spy 包住 store.knowledgeOutboxEnqueue
 *  捕获入队参数；断言 kind、幂等键与封闭事件体（断言仍由入队前的 assertKnowledgeCaseEvent 执行）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import { createCandidateProvenanceService } from '../src/delivery/candidate-provenance-service.js';
import { createCandidateProvenanceWiring } from '../src/wiring/candidate-provenance-wiring.js';
import type { ProvenanceSource } from '../src/delivery/candidate-provenance-model.js';
import type { ReviewRecord, RunRecord } from '../src/store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const run = {
  runId: 'run-signal',
  workId: null,
  workspace: { projectId: 'proj-signal' },
  knowledge: { pluginId: 'kn-p' },
  inputDigest: 'digest-input',
} as unknown as RunRecord;

const review = (note?: string): ReviewRecord => ({
  reviewId: 'rev-signal',
  runId: run.runId,
  state: 'APPROVED',
  requestedBy: 'session:req',
  note,
  revision: 2,
  createdAt: '2026-12-11T00:00:00.000Z',
  updatedAt: '2026-12-11T00:00:01.000Z',
});

type Probe = {
  store: {
    knowledgeOutboxEnqueue: (kind: string, eventId: string, payload: unknown, at: string) => string;
    runGet: (runId: string) => RunRecord | undefined;
  };
  captureKnowledgeSignal: (run: RunRecord, kind: KnowledgeCaptureEvent['kind'], eventId: string) => void;
  captureReviewDecision: (run: RunRecord, review: ReviewRecord) => void;
  recordCandidateProvenanceRegistered: (input: { runId: string; artifactName: string }) => void;
};

const fixture = async (t: any) => {
  const root = await mkdtemp(join(tmpdir(), 'orc08-signals-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => {
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  const probe = service as unknown as Probe;
  const captured: KnowledgeCaptureEvent[] = [];
  const original = probe.store.knowledgeOutboxEnqueue.bind(probe.store);
  probe.store.knowledgeOutboxEnqueue = (kind, eventId, payload, at) => {
    captured.push(payload as KnowledgeCaptureEvent);
    return original(kind, eventId, payload, at);
  };
  return { probe, captured };
};

test('A1 决定：decision.approved 以包号作幂等键写入，事件体只有标识与摘要', async (t) => {
  const { probe, captured } = await fixture(t);
  probe.captureKnowledgeSignal(run, 'decision.approved', 'decision:pkg-1');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].kind, 'decision.approved');
  assert.equal(captured[0].eventId, 'decision:pkg-1');
  assert.equal(captured[0].runId, run.runId);
  assert.equal(captured[0].pluginId, 'kn-p');
  assert.equal(captured[0].projectId, 'proj-signal');
  assert.equal(captured[0].inputDigest, 'digest-input');
});

test('复核意见：有意见文本时 qc.completed 与 review.commented 各一条', async (t) => {
  const { probe, captured } = await fixture(t);
  probe.captureReviewDecision(run, review('核对通过'));
  assert.deepEqual(captured.map((event) => event.kind), ['qc.completed', 'review.commented']);
  assert.equal(captured[0].eventId, 'review:rev-signal');
  assert.equal(captured[1].eventId, 'review:rev-signal:commented');
});

test('复核意见：无意见文本时只写 qc.completed', async (t) => {
  const { probe, captured } = await fixture(t);
  probe.captureReviewDecision(run, review('   '));
  assert.deepEqual(captured.map((event) => event.kind), ['qc.completed']);
});

/** 候选来源登记服务：内存库 + 指向 fixture 的 Run；onRegistered 可选，用来验证默认 no-op。 */
const openProvenance = (
  t: TestContext,
  probe: Probe,
  onRegistered?: (input: { runId: string; artifactName: string; actor: string }) => void,
) => {
  const db = openFixtureDb(t);
  const originalRunGet = probe.store.runGet.bind(probe.store);
  probe.store.runGet = (runId) => (runId === run.runId ? run : originalRunGet(runId));
  const service = createCandidateProvenanceService({
    db,
    sourceOf: (runId) => (runId === run.runId ? ({ runId } as unknown as ProvenanceSource) : undefined),
    authorize: () => {},
    runScopeAuthorize: () => {},
    now: () => '2026-12-11T00:00:00.000Z',
    ...(onRegistered === undefined ? {} : { onRegistered }),
  });
  return { service, close: () => closeFixtureDb(db) };
};

test('候选来源登记：register 成功写入 revision.manual_edited，事件体无越权键', async (t) => {
  const { probe, captured } = await fixture(t);
  const opened = openProvenance(t, probe, (input) => probe.recordCandidateProvenanceRegistered(input));
  t.after(() => opened.close());
  opened.service.register(run.runId, 'candidate.json', 'system');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].kind, 'revision.manual_edited');
  assert.equal(captured[0].eventId, 'revision:run-signal:candidate.json');
  assert.equal(captured[0].runId, run.runId);
  assert.equal(captured[0].pluginId, 'kn-p');
  // 键集合只允许 knowledge-case-payload.ts 的 ALLOWED_KEYS；操作者不进事件体。
  assert.deepEqual(Object.keys(captured[0]).sort(), [
    'contributor', 'eventId', 'inputDigest', 'kind', 'pluginId', 'projectId', 'projectionVersion', 'runId',
  ]);
});

test('候选来源登记：未注入出口时 register 仍成功但不发信号（默认 no-op）', async (t) => {
  const { probe, captured } = await fixture(t);
  const opened = openProvenance(t, probe);
  t.after(() => opened.close());
  assert.equal(opened.service.register(run.runId, 'candidate.json', 'system').revision, 1);
  assert.equal(captured.length, 0);
});

test('装配层：接线把 onRegistered 透传给登记服务，登记成功后宿主收到同一组 runId / artifactName', async (t) => {
  const calls: { runId: string; artifactName: string; actor: string }[] = [];
  const host = {
    recordCandidateProvenanceRegistered: (input: { runId: string; artifactName: string; actor: string }) => {
      calls.push(input);
    },
  };
  // 接线层的 sourceOf 会读 snapshot 与 model；补成可投影的最小 Run。
  const registeredRun = {
    ...run,
    model: null,
    dispatchedThrough: null,
    snapshot: { state: 'SUCCEEDED', revision: 1 },
  } as unknown as RunRecord;
  const db = openFixtureDb(t);
  const wiring = createCandidateProvenanceWiring({
    db,
    runGet: (runId) => (runId === registeredRun.runId ? registeredRun : undefined),
    runScopeAuthorize: () => {},
    workGet: () => undefined,
    formationLatestByWork: () => undefined,
    reviewsForRun: () => [],
    inputs: () => ({ items: [], total: 0 }),
    authorize: () => {},
    now: () => '2026-12-11T00:00:00.000Z',
    onRegistered: (input) => host.recordCandidateProvenanceRegistered(input),
  });
  t.after(() => closeFixtureDb(db));
  wiring.register(registeredRun.runId, 'candidate.json', 'system');
  assert.deepEqual(calls, [{ runId: 'run-signal', artifactName: 'candidate.json', actor: 'system' }]);
});
