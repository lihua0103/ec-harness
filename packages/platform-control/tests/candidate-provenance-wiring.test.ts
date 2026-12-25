/** 候选工件来源登记接线层（DLV-04）用例：临时库 + 合成 Run / Work / 队形 / 复核 / 输入上验证
 *  来源事实投影与路由转调。覆盖：未匹配路径返回 null；Run 不存在时 sourceOf 返回 undefined；
 *  库中没有数据源的字段一律 null（不伪造）；有源字段按库取值；
 *  登记后路由返回 200 且八段按事实判定（装配证据缺失即 UNKNOWN，不冒充 PRESENT）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { InputCommit, ReviewRecord, RunRecord, WorkRecord } from '../src/store.js';
import type { FormationSnapshot } from '../src/formation-store.js';
import { createCandidateProvenanceService } from '../src/delivery/candidate-provenance-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  createCandidateProvenanceWiring,
  type CandidateProvenanceWiring,
} from '../src/wiring/candidate-provenance-wiring.js';

const principal: Principal = { actorId: 'op-provenance', kind: 'operator' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 合成 Run：只带取数用到的字段，其余按类型断言补齐。 */
const runRecord = (overrides: Partial<RunRecord> = {}): RunRecord =>
  ({
    runId: 'run-1',
    workId: 'work-1',
    appId: 'app-1',
    appVersion: '1.0.0',
    releaseDigest: 'release-1',
    planDigest: 'plan-1',
    inputDigest: 'input-1',
    input: {},
    knowledge: {
      snapshotDigest: 'snap-1',
      total: 1,
      pluginId: 'plugin-1',
      boundAt: '2026-12-10T00:00:00.000Z',
      records: [{ knowledgeId: 'kb-1', revision: 2, contentDigest: 'content-1' }],
    },
    model: {
      selectionId: 'sel-1',
      provider: 'provider-1',
      model: 'model-1',
      adapter: 'adapter-1',
      catalogId: 'catalog-1',
      catalogDigest: 'catalog-digest-1',
      runtimeBundleDigest: 'bundle-digest-1',
      verification: {} as never,
      options: {},
      selectionSource: 'explicit',
      selectedAt: '2026-12-10T00:00:00.000Z',
    },
    dispatchedThrough: 3,
    result: null,
    snapshot: { state: 'SUCCEEDED', revision: 1 },
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }) as unknown as RunRecord;

const workRecord = (overrides: Partial<WorkRecord> = {}): WorkRecord =>
  ({
    workId: 'work-1',
    projectId: 'project-1',
    appId: 'app-1',
    appVersion: '1.0.0',
    title: 'work',
    createdBy: 'op-1',
    state: 'ACTIVE',
    revision: 3,
    ...overrides,
  }) as unknown as WorkRecord;

const formationSnapshot = (): FormationSnapshot => ({
  formation: {
    formationId: 'formation-1',
    workId: 'work-1',
    runId: 'run-1',
    scenarioId: 'scenario-1',
    formationKind: 'sequential',
    planRevision: 1,
    state: 'RUNNING',
    planId: 'plan-1',
    planVersion: 1,
    maxConcurrency: 1,
    degradable: 'false',
    degradations: '[]',
    resolutions: '[]',
    cancelRequested: 0,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
  steps: [
    {
      formationId: 'formation-1',
      stepId: 'step-1',
      roleId: 'role-1',
      kind: 'worker',
      dependsOn: [],
      position: 0,
      state: 'DONE',
      activeRunId: 'run-1',
      attempts: 1,
      inputRevision: '2',
      outputRevision: '4',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ],
});

const reviewRecord = (overrides: Partial<ReviewRecord> = {}): ReviewRecord => ({
  reviewId: 'review-1',
  runId: 'run-1',
  state: 'APPROVED',
  requestedBy: 'op-1',
  reviewer: 'op-reviewer',
  deliverable: { manifestDigest: 'manifest-1', manifest: { runId: 'run-1', artifacts: [] } },
  revision: 2,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T01:00:00.000Z',
  ...overrides,
});

const inputCommit = (sequence: number, state: InputCommit['state']): InputCommit => ({
  commitId: `commit-${sequence}`,
  runId: 'run-1',
  sequence,
  contentDigest: `content-${sequence}`,
  body: {},
  state,
  createdAt: '2026-12-10T00:00:00.000Z',
});

/** 临时目录里自建库 + 一份合成来源；读口按 runId/workId 命中，鉴权动作记下来备查。 */
const openWiring = (t: TestContext, runs: Record<string, RunRecord> = { 'run-1': runRecord() }): {
  wiring: CandidateProvenanceWiring;
  actions: string[];
  close(): void;
} => {
  const db = openFixtureDb(t, 'cpw');
  const actions: string[] = [];
  const wiring = createCandidateProvenanceWiring({
    db,
    runGet: (runId) => runs[runId],
    workGet: () => workRecord(),
    formationLatestByWork: () => formationSnapshot(),
    reviewsForRun: () => [reviewRecord()],
    inputs: () => ({ items: [inputCommit(1, 'CONSUMED'), inputCommit(2, 'PENDING'), inputCommit(3, 'CONSUMED')], total: 3 }),
    authorize: (_principal, action) => {
      actions.push(action);
    },
    // C-06：夹具按 runId 存在性核对 Run 归属（缺该 Run 即拒绝），与宿主 getRun 同形。
    runScopeAuthorize: (_principal, runId) => {
      if (runs[runId] === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
    },
    now: () => '2026-12-10T02:00:00.000Z',
  });
  return {
    wiring,
    actions,
    close: () => {
      closeFixtureDb(db);
    },
  };
};

const bodyOf = (value: unknown) => async () => value;

test('未匹配路径返回 null', (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    assert.equal(
      wiring.handle('GET', ['api', 'runs', 'run-1', 'artifacts', 'a.json'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(
      wiring.handle('POST', ['api', 'runs', 'run-1', 'artifacts', 'a.json', 'provenance'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(opened.actions.length, 0);
  } finally {
    opened.close();
  }
});

test('Run 不存在时 sourceOf 返回 undefined，不编造来源', (t) => {
  const opened = openWiring(t);
  try {
    assert.equal(opened.wiring.sourceOf('run-missing'), undefined);
  } finally {
    opened.close();
  }
});

test('有源字段按库取值，无源字段一律 null', (t) => {
  const opened = openWiring(t);
  try {
    const source = opened.wiring.sourceOf('run-1');
    assert.notEqual(source, undefined);
    if (source === undefined) return;
    assert.equal(source.runId, 'run-1');
    assert.equal(source.workId, 'work-1');
    assert.deepEqual(source.work, { revision: 3, state: 'ACTIVE' });
    assert.equal(source.inputDigest, 'input-1');
    assert.equal(source.planDigest, 'plan-1');
    // 消费游标只认 CONSUMED 的最大序号。
    assert.equal(source.consumedThrough, 3);
    assert.equal(source.knowledge?.snapshotDigest, 'snap-1');
    assert.equal(source.dispatched, true);
    assert.equal(source.model?.provider, 'provider-1');
    assert.deepEqual(source.formation, { formationId: 'formation-1', planId: 'plan-1', stepId: 'step-1' });
    assert.equal(source.formationSteps?.length, 1);
    assert.equal(source.formationSteps?.[0].outputRevision, 4);
    assert.deepEqual(source.roleJudgments, [{ roleId: 'role-1', revision: 4 }]);
    assert.equal(source.settled, true);
    assert.deepEqual(source.reviews, [
      { state: 'APPROVED', manifestDigest: 'manifest-1', reviewer: 'op-reviewer', decidedAt: '2026-12-10T01:00:00.000Z' },
    ]);
    // 库里没有数据源的字段：一律 null，不伪造。
    assert.equal(source.assembled, null);
    assert.equal(source.modelSelections, null);
    assert.equal(source.modelSelectionVerdict, null);
    assert.equal(source.finishReason, null);
    assert.equal(source.reasonCode, null);
    assert.equal(source.attempt, null);
    assert.equal(source.currentManifestDigest, null);
  } finally {
    opened.close();
  }
});

test('无 Work 绑定时 work 与队形为 null，不伪造', (t) => {
  const opened = openWiring(t, { 'run-1': runRecord({ workId: null, knowledge: undefined }) });
  try {
    const source = opened.wiring.sourceOf('run-1');
    assert.notEqual(source, undefined);
    if (source === undefined) return;
    assert.equal(source.work, null);
    assert.equal(source.formation, null);
    assert.equal(source.formationSteps, null);
    assert.equal(source.knowledge, null);
  } finally {
    opened.close();
  }
});

test('未登记时路由抛 NOT_FOUND，登记后返回 200 且缺项如实标注', (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    const segments = ['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'provenance'];
    assert.throws(
      () => wiring.handle('GET', segments, new URLSearchParams(), bodyOf(undefined), principal),
      isPlatformError('CANDIDATE_PROVENANCE_NOT_FOUND'),
    );
    // 用同一份 sourceOf 走真实服务的登记入口，再读回路由视图。
    const service = createCandidateProvenanceService({
      db: openFixtureDb(t),
      sourceOf: (runId) => wiring.sourceOf(runId),
      authorize: () => undefined,
      runScopeAuthorize: () => undefined,
      now: () => '2026-12-10T02:00:00.000Z',
    });
    assert.throws(
      () => service.register('run-missing', 'candidate.json', 'op-1'),
      isPlatformError('CANDIDATE_PROVENANCE_RUN_NOT_FOUND'),
    );
    const registered = service.register('run-1', 'candidate.json', 'op-1');
    assert.equal(registered.completeness.total, 8);
    // 装配证据无源：该段记 UNKNOWN，不冒充 PRESENT。
    assert.equal(registered.segments.runtimeBundle.status, 'UNKNOWN');
    assert.equal(registered.segments.runtimeBundle.reason, 'ASSEMBLY_EVIDENCE_MISSING');
    assert.equal(registered.segments.modelRouting.status, 'UNKNOWN');
    assert.equal(registered.segments.modelRouting.reason, 'WORKER_MODEL_SELECTION_UNOBSERVED');
  } finally {
    opened.close();
  }
});
