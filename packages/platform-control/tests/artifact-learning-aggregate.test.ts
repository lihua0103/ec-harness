/** EL13S3C4B1 制品学习态异步聚合层真测：真实本地读端（lookupLearningReceiptAuthority /
 *  readArtifactCorrectionSet / lookupCorrectionActivationSource）+ 真实终稿夹具底层库 + PK 语义端底层桩。
 *  覆盖：多案取最晚 activationAt、不因新 ACTIVE 盖别案失败、无关联真终稿、无纠错、旧知识不可当新知识、
 *  错域、异步撤回/集合变化前后比对拒、缺证/不可用/未知错分态、请求契约与远程证据校验。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HTTP_FINAL_RECEIPT_FIXTURE as FX, installFinalReceiptPgMock } from './final-receipt-pg-fixture.js';
import type { ClinicalCorrection } from '@ec-clinical/platform-knowledge/learning';
import type { ArtifactRecord, RunRecord } from '../src/store.js';
import type { KnowledgeCaseEvent, KnowledgeCaseEventSemantics } from '../src/knowledge-case-payload.js';
import type { ArtifactCorrectionSetReads } from '../src/collaboration/artifact-correction-set.js';
import type {
  ActivationProposalInput,
  ActivationProposalScope,
  ActivationProposalVerdict,
} from '../src/collaboration/artifact-learning-aggregate.js';

const pgMock = await installFinalReceiptPgMock();
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { createArtifactLearningAggregator } = await import('../src/collaboration/artifact-learning-aggregate.js');
const { correctionEvidence } = await import('../src/learning/correction-evidence.js');
pgMock.assertNoRealPgConnectionLoads();

const ORG = FX.org;
const SNAP = FX.snap;
const SHA = FX.sha;
const DIGEST_INPUT = 'b'.repeat(64);
const DEC_SCOPE = { tenantId: ORG, projectId: 'P1', orgId: ORG, regionId: 'CN' };
const DEC_TRUSTED = { actorId: 'operator1', roleId: 'clinician', now: '2026-12-21T00:00:01.000Z' };
const TRUSTED = { actorId: 'operator1', orgId: ORG, regionId: 'CN' };

const CLINICAL: ClinicalCorrection = {
  roleId: 'clinical.dm-programmer',
  scenario: 'dvp.produce',
  roleVersion: 'v1',
  edc: 'edc-1',
  baseline: 'baseline-1',
  visit: 'visit-1',
  form: 'form-1',
  field: 'field-1',
  condition: 'condition-1',
  before: 'OPTIONAL',
  after: 'REQUIRED',
  reasonCode: 'METADATA',
};

const RUN = {
  runId: 'run-p1',
  inputDigest: DIGEST_INPUT,
  knowledge: {
    snapshotDigest: SNAP,
    total: 1,
    pluginId: 'dm-dvp',
    projectId: 'P1',
    orgId: ORG,
    region: 'CN',
    boundAt: '2026-12-21T00:00:00.000Z',
  },
} as unknown as RunRecord;

const FILE = {
  name: 'visit-1.dicom',
  digest: SHA,
  createdAt: '2026-12-21T01:00:00.000Z',
  sealedAt: '2026-12-21T01:00:01.000Z',
  sealedPath: '/sealed/visit-1.dicom',
} as unknown as ArtifactRecord;

const EV = correctionEvidence(RUN, [FILE], CLINICAL);
assert.equal(EV.artifactDigest, SHA, '真实指纹摘要须等于目标制品摘要');

type Row = Record<string, unknown>;

const payloadOf = (
  correctionId: string,
  clinical: ClinicalCorrection,
  ev: { artifactDigest: string; artifactRef: string },
): KnowledgeCaseEvent => ({
  eventId: `revision:run-p1:correction:${correctionId}`,
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited',
  runId: 'run-p1',
  pluginId: 'dm-dvp',
  projectId: 'P1',
  inputDigest: DIGEST_INPUT,
  artifactDigest: ev.artifactDigest,
  payloadVersion: 2,
  semantics: {
    note: clinical.reasonCode,
    clinical,
    evidence: {
      runId: 'run-p1',
      correctionId,
      artifactRef: ev.artifactRef,
      artifactDigest: ev.artifactDigest,
      inputDigest: DIGEST_INPUT,
    },
  } as KnowledgeCaseEventSemantics,
} as KnowledgeCaseEvent);

const correctionRow = (correctionId: string, over: Row = {}): Row => ({
  correction_id: correctionId,
  run_id: 'run-p1',
  note: 'SENSITIVE-NOTE-不得外传',
  created_at: '2026-12-21T03:00:00.000Z',
  ...over,
});

const outboxRow = (payload: unknown, over: Row = {}): Row => {
  const eventId = typeof payload === 'object' && payload !== null
    && typeof (payload as { eventId?: unknown }).eventId === 'string'
    ? (payload as { eventId: string }).eventId
    : '';
  return {
    message_id: `msg-${eventId}`,
    kind: 'revision.manual_edited',
    event_id: eventId,
    state: 'PENDING',
    payload: JSON.stringify(payload),
    created_at: '2026-12-21T03:00:01.000Z',
    updated_at: '2026-12-21T03:00:02.000Z',
    ...over,
  };
};

const sources = () => ({
  provenanceOf: (query: { runId: string }) => ({
    producerRunId: query.runId,
    formationId: 'formation-a',
    reviewAttemptId: 'attempt-1',
    snapshotDigest: SNAP,
    scope: { orgId: ORG, regionId: 'CN', projectId: 'P1', sceneId: 'S1', formationVersion: 'v1' },
    tenantId: ORG,
    artifactId: 'art-1',
    roleId: 'clinical.dm',
  }),
  consumerAuthorizationOf: () => ({
    consumerRunId: 'run-c1',
    allowedConsumerRunIds: ['run-c1'],
    allowedPurposes: ['scoring', 'learning'] as const,
    authorized: true,
    allowedTenants: [ORG] as const,
    allowedProjects: ['P1'] as const,
  }),
});

const requestOf = (patch: Record<string, unknown> = {}) => ({
  scope: { orgId: ORG, regionId: 'CN', projectId: 'P1', sceneId: 'S1', formationVersion: 'v1' },
  tenantId: ORG,
  artifactId: 'art-1',
  producerRunId: 'run-p1',
  formationId: 'formation-a',
  reviewAttemptId: 'attempt-1',
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'sub-1',
  artifact: { path: 'out/final.json', sha256: SHA, sizeBytes: 3, mediaType: 'application/json' },
  digests: { guidance: 'c'.repeat(64), knowledgeManifest: 'd'.repeat(64), input: DIGEST_INPUT },
  eligibility: { frozenAt: FX.now, snapshotDigest: SNAP },
  consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  producer: { roleId: 'clinical.dm', modelId: 'm-1' },
  ...patch,
});

const decisionInput = () => ({
  schemaVersion: 'decision-evidence/v1',
  evidenceId: 'ev-1',
  idempotencyKey: 'idem-1',
  runId: 'run-p1',
  projectId: 'P1',
  scenarioId: 'S1',
  target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'v1', revision: 1, sha256: SHA },
  knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: SNAP, scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '依据当前项目知识采纳该制品',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId: 'run-p1' }],
  observedAt: '2026-12-21T00:00:00.000Z',
  sourceEventId: 'src-1',
  state: 'ACTIVE',
});

interface FixtureDb {
  prepare(sql: string): unknown;
  transaction<T>(action: () => T): T;
  transactionDepth?: number;
}

interface Fixture {
  db: FixtureDb;
  store: unknown;
}

const systemOf = (fx: Fixture) => createFinalReceiptProductionSystem({
  store: fx.store as never,
  db: fx.db as never,
  sources: sources() as never,
  now: () => FX.now,
});

const seedDecision = (fx: Fixture) => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as FixtureDb).transaction(() =>
    store.appendDecision(DEC_SCOPE as never, decisionInput() as never, DEC_TRUSTED as never));
};

const issueWith = (fx: Fixture, patch: Record<string, unknown> = {}) => {
  const { service } = systemOf(fx);
  return service.issueFinalReceipt(requestOf(patch) as never, TRUSTED as never);
};

const revokeReceipt = (fx: Fixture, receiptId: string): void => {
  const service = systemOf(fx).service as unknown as {
    revokeFinalReceipt(id: string, options: Record<string, unknown>): unknown;
  };
  service.revokeFinalReceipt(receiptId, { actor: 'operator1', reason: 'qc-finding', authorization: () => true });
};

const stateOf = () => ({ rows: [] as Row[], outbox: [] as Row[], orgId: null as string | null });
type CorrectionState = ReturnType<typeof stateOf>;

/** 组合连接：终稿/决策/绑定查询交给真实夹具库，纠错与 outbox 走本地内存表；app.org_id 事务局部。 */
const makeDb = (base: FixtureDb, state: CorrectionState) => {
  let ownDepth = 0;
  const normalize = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
  const db = {
    get transactionDepth(): number {
      const baseDepth = base.transactionDepth;
      return typeof baseDepth === 'number' ? Math.max(baseDepth, ownDepth) : ownDepth;
    },
    prepare(sql: string): unknown {
      const normalized = normalize(sql);
      if (normalized.includes("current_setting('app.org_id'")) {
        return { get: (): Row => ({ org_id: state.orgId }) };
      }
      if (normalized.includes("set_config('app.org_id'")) {
        return {
          get: (...params: unknown[]): Row => {
            state.orgId = String(params[0]);
            return { set_config: state.orgId };
          },
        };
      }
      if (normalized.includes('FROM run_corrections')) {
        if (normalized.includes('run_id=? AND correction_id=?')) {
          return {
            all: (...params: unknown[]): Row[] =>
              state.rows.filter((row) => row['run_id'] === params[0] && row['correction_id'] === params[1]),
          };
        }
        return {
          all: (...params: unknown[]): Row[] => state.rows
            .filter((row) => row['run_id'] === params[0])
            .slice()
            .sort((a, b) => {
              const ka = `${String(a['correction_id'])}\u0000${String(a['created_at'])}`;
              const kb = `${String(b['correction_id'])}\u0000${String(b['created_at'])}`;
              return ka < kb ? -1 : ka > kb ? 1 : 0;
            })
            .map((row) => ({ correction_id: row['correction_id'] })),
        };
      }
      if (normalized.includes('FROM knowledge_capture_outbox')) {
        return {
          all: (...params: unknown[]): Row[] =>
            state.outbox.filter((row) => row['kind'] === params[0] && row['event_id'] === params[1]),
        };
      }
      return base.prepare(sql);
    },
    transaction<T>(action: () => T): T {
      ownDepth++;
      const orgSnap = state.orgId;
      try {
        return base.transaction(action);
      } finally {
        // 与真实 is_local 语义一致：事务结束即恢复调用前租户上下文。
        state.orgId = orgSnap;
        ownDepth--;
      }
    },
  };
  return db;
};

interface HarnessOptions {
  readonly corrections?: ReadonlyArray<{ id: string; clinical?: ClinicalCorrection; over?: Row; outboxOver?: Row }>;
  readonly files?: readonly ArtifactRecord[];
  readonly linked?: boolean;
  readonly activation?: (
    scope: ActivationProposalScope,
    input: ActivationProposalInput,
  ) => ActivationProposalVerdict | Promise<ActivationProposalVerdict>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const fx = pgMock.createFixture() as unknown as Fixture;
  const state = stateOf();
  const db = makeDb(fx.db, state);
  const store = {
    db,
    transaction<T>(action: () => T): T { return db.transaction(action); },
  };
  const files = options.files ?? [FILE];
  const corrections = options.corrections ?? [{ id: 'corr-1' }];
  state.rows = corrections.map((item) => correctionRow(item.id, item.over ?? {}));
  state.outbox = corrections.map((item) => {
    const clinical = item.clinical ?? CLINICAL;
    const ev = correctionEvidence(RUN, files, clinical);
    return outboxRow(payloadOf(item.id, clinical, ev), item.outboxOver ?? {});
  });
  const linked = options.linked ?? true;
  seedDecision(fx);
  const issued = issueWith(fx, linked ? { evidenceId: 'ev-1' } : {});
  const calls: Array<{ scope: ActivationProposalScope; input: ActivationProposalInput; txDepth: number }> = [];
  const activation = options.activation
    ?? (() => ({ kind: 'VALID' as const, evidence: { activationAt: '2026-12-21T00:00:05.000Z' } }));
  const reads: ArtifactCorrectionSetReads = { runOf: () => RUN, artifactsOf: () => files };
  const aggregator = createArtifactLearningAggregator({
    store: store as never,
    reads,
    activationOf: async (scope, input) => {
      calls.push({ scope, input, txDepth: db.transactionDepth });
      return activation(scope, input);
    },
  });
  const input = {
    runId: 'run-p1',
    target: { runId: 'run-p1', name: FILE.name, createdAt: FILE.createdAt, digest: FILE.digest },
    selected: { receiptId: issued.receiptId, artifactId: 'art-1', version: 'v1', revision: 1, sha256: SHA },
    knowledge: { entryId: 'kn-1', revision: 2, contentDigest: SNAP },
  };
  return { fx, state, db, issued, calls, aggregator, input };
};

test('正例：多案全 VALID 聚合一条 ACTIVE，取最晚真实 activationAt 且远程不持事务', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const atByCorr: Record<string, string> = {
    'corr-1': '2026-12-21T00:00:09.000Z',
    'corr-2': '2026-12-21T00:00:05.000Z',
  };
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: (_scope, input) => ({ kind: 'VALID', evidence: { activationAt: atByCorr[input.correctionId]! } }),
  });
  const verdict = await h.aggregator.aggregate(DEC_SCOPE, h.input);
  assert.ok(verdict.kind === 'ACTIVE', JSON.stringify(verdict));
  assert.deepEqual(verdict.record, {
    entryId: 'kn-1',
    revision: 1,
    sha256: SHA,
    state: 'ACTIVE',
    at: '2026-12-21T00:00:09.000Z',
    receiptId: h.issued.receiptId,
    decisionId: 'ev-1',
    correctionIds: ['corr-1', 'corr-2'],
  });
  assert.equal(h.calls.length, 4, '首轮逐案 2 次 + 终批并行 2 次');
  const ev2 = correctionEvidence(RUN, [FILE], clinical2);
  for (const call of h.calls) {
    assert.equal(call.txDepth, 0, '远程调用期间不得持事务');
    assert.equal(call.scope.pluginId, 'dm-dvp', 'pluginId 只取权威 run');
    assert.equal(call.scope.orgId, ORG);
    assert.equal(call.scope.region, 'CN');
    assert.equal(call.input.projectId, 'P1');
    assert.equal(call.input.runId, 'run-p1');
    assert.equal(call.input.artifactDigest, SHA);
    assert.deepEqual(call.input.knowledge, { entryId: 'kn-1', revision: 2, contentDigest: SNAP });
  }
  assert.equal(h.calls[0]!.input.artifactRef, EV.artifactRef);
  assert.equal(h.calls[1]!.input.artifactRef, ev2.artifactRef);
  assert.equal(JSON.stringify(verdict).includes('SENSITIVE-NOTE'), false);
});

test('不因新 ACTIVE 盖别案失败：任一案非 VALID 整体不产 ACTIVE', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const firstValid = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: (_scope, input) => input.correctionId === 'corr-1'
      ? { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } }
      : { kind: 'INVALID', reason: 'evidence.artifact' },
  });
  assert.deepEqual(await firstValid.aggregator.aggregate(DEC_SCOPE, firstValid.input),
    { kind: 'INVALID', reason: 'evidence.artifact' });
  const secondValid = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: (_scope, input) => input.correctionId === 'corr-1'
      ? { kind: 'UNAVAILABLE', reason: 'row.invalid' }
      : { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } },
  });
  assert.deepEqual(await secondValid.aggregator.aggregate(DEC_SCOPE, secondValid.input),
    { kind: 'UNAVAILABLE', reason: 'row.invalid' });
});

test('无关联：真终稿存在但无决策绑定 → NO_ASSOCIATION 且零远程', async () => {
  const h = makeHarness({ linked: false });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'NO_ASSOCIATION', reason: 'no.association' });
  assert.equal(h.calls.length, 0);
});

test('无纠错：集合空 → NOT_FOUND set.empty', async () => {
  const h = makeHarness({ corrections: [] });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'NOT_FOUND', reason: 'set.empty' });
  assert.equal(h.calls.length, 0);
});

test('旧知识不能当新知识：knowledge 三元组不符 → INVALID knowledge.mismatch', async () => {
  const h = makeHarness();
  const input = { ...h.input, knowledge: { entryId: 'kn-1', revision: 3, contentDigest: SNAP } };
  const verdict = await h.aggregator.aggregate(DEC_SCOPE, input);
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'knowledge.mismatch', JSON.stringify(verdict));
  assert.equal(h.calls.length, 0);
});

test('错域：跨租户/跨组织/跨区域 → INVALID 且零远程调用', async () => {
  const h = makeHarness();
  for (const scope of [
    { ...DEC_SCOPE, tenantId: 'ORG2' },
    { ...DEC_SCOPE, orgId: 'ORG2' },
    { ...DEC_SCOPE, regionId: 'EU' },
  ]) {
    const verdict = await h.aggregator.aggregate(scope, h.input);
    assert.equal(verdict.kind, 'INVALID', JSON.stringify({ scope, verdict }));
  }
  assert.equal(h.calls.length, 0);
});

test('异步撤回：远程调用期间终稿撤回 → 前后比对变更拒 INVALID changed', async () => {
  const h = makeHarness({
    activation: () => {
      revokeReceipt(h.fx, h.issued.receiptId);
      return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
    },
  });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'INVALID', reason: 'changed' });
});

test('异步集合变化：远程调用期间新增纠错 → 前后比对变更拒 INVALID changed', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const h = makeHarness({
    activation: () => {
      h.state.rows.push(correctionRow('corr-2', { created_at: '2026-12-21T04:00:00.000Z' }));
      const ev2 = correctionEvidence(RUN, [FILE], clinical2);
      h.state.outbox.push(outboxRow(payloadOf('corr-2', clinical2, ev2), {
        created_at: '2026-12-21T04:00:01.000Z',
      }));
      return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
    },
  });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'INVALID', reason: 'changed' });
});

test('缺证与不可用：PK NOT_FOUND/UNAVAILABLE 如实分态', async () => {
  const missing = makeHarness({ activation: () => ({ kind: 'NOT_FOUND', reason: 'case.missing' }) });
  assert.deepEqual(await missing.aggregator.aggregate(DEC_SCOPE, missing.input),
    { kind: 'NOT_FOUND', reason: 'case.missing' });
  const unavailable = makeHarness({ activation: () => ({ kind: 'UNAVAILABLE', reason: 'row.invalid' }) });
  assert.deepEqual(await unavailable.aggregator.aggregate(DEC_SCOPE, unavailable.input),
    { kind: 'UNAVAILABLE', reason: 'row.invalid' });
});

test('远程证据校验：非法 activationAt/畸形判定不伪 ACTIVE', async () => {
  const badTime = makeHarness({ activation: () => ({ kind: 'VALID', evidence: { activationAt: 'not-a-time' } }) });
  assert.deepEqual(await badTime.aggregator.aggregate(DEC_SCOPE, badTime.input),
    { kind: 'INVALID', reason: 'activation.time' });
  const malformed = makeHarness({
    activation: () => ({ kind: 'WEIRD', reason: 'x' }) as unknown as ActivationProposalVerdict,
  });
  assert.deepEqual(await malformed.aggregator.aggregate(DEC_SCOPE, malformed.input),
    { kind: 'UNAVAILABLE', reason: 'verdict.invalid' });
});

test('未知错：远程异常与本地读端异常原样上抛', async () => {
  const remote = makeHarness({ activation: () => { throw new Error('remote-boom'); } });
  await assert.rejects(remote.aggregator.aggregate(DEC_SCOPE, remote.input), /remote-boom/);
  const h = makeHarness();
  const broken = createArtifactLearningAggregator({
    store: { db: h.db, transaction: <T>(action: () => T): T => h.db.transaction(action) } as never,
    reads: { runOf: () => { throw new Error('disk-on-fire'); }, artifactsOf: () => [FILE] },
    activationOf: async () => ({ kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } }),
  });
  await assert.rejects(broken.aggregate(DEC_SCOPE, h.input), /disk-on-fire/);
});

test('契约错：请求形状/摘要不符/未给字段伪造一律拒绝', async () => {
  const h = makeHarness();
  await assert.rejects(h.aggregator.aggregate(DEC_SCOPE, { ...h.input, extra: 1 }),
    /LEARNING_AGGREGATE_INPUT_INVALID/);
  await assert.rejects(h.aggregator.aggregate(DEC_SCOPE, {
    ...h.input,
    selected: { ...h.input.selected, sha256: 'f'.repeat(64) },
  }), /LEARNING_AGGREGATE_INPUT_INVALID/);
  await assert.rejects(h.aggregator.aggregate(DEC_SCOPE, {
    ...h.input,
    knowledge: { entryId: 'kn-1', revision: 2 },
  }), /LEARNING_AGGREGATE_INPUT_INVALID/);
  assert.equal(h.calls.length, 0);
});

test('多案终批：初验全有效后同一冻结请求一次并行终验，次数 4 且事务深度 0', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  let inBatch = 0;
  let maxInBatch = 0;
  let batchStarted = 0;
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: async () => {
      if (h.calls.length <= 2) {
        return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
      }
      inBatch += 1;
      batchStarted += 1;
      maxInBatch = Math.max(maxInBatch, inBatch);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inBatch -= 1;
      return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
    },
  });
  const verdict = await h.aggregator.aggregate(DEC_SCOPE, h.input);
  assert.ok(verdict.kind === 'ACTIVE', JSON.stringify(verdict));
  assert.equal(h.calls.length, 4, '首轮逐案 2 次 + 终批并行 2 次');
  assert.equal(batchStarted, 2);
  assert.equal(maxInBatch, 2, '终批须并行发起');
  assert.ok(Object.isFrozen(h.calls[2]!.input), '终批复用冻结请求');
  assert.ok(Object.isFrozen(h.calls[2]!.scope), '终批复用冻结作用域');
  assert.deepEqual(h.calls[2]!.input, h.calls[0]!.input, '终批与首轮同请求');
  assert.deepEqual(h.calls[3]!.input, h.calls[1]!.input, '终批与首轮同请求');
  for (const call of h.calls) assert.equal(call.txDepth, 0);
});

test('终批一案失效：不得 ACTIVE，且不被他案最新时间覆盖', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: (_scope, input) => {
      if (h.calls.length <= 2) {
        return {
          kind: 'VALID',
          evidence: { activationAt: input.correctionId === 'corr-1' ? '2026-12-21T00:00:09.000Z' : '2026-12-21T00:00:05.000Z' },
        };
      }
      return input.correctionId === 'corr-1'
        ? { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:09.000Z' } }
        : { kind: 'INVALID', reason: 'evidence.artifact' };
    },
  });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'INVALID', reason: 'evidence.artifact' });
  assert.equal(h.calls.length, 4);
});

test('终批任一时间变化：不得 ACTIVE', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: (_scope, input) => h.calls.length <= 2
      ? { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } }
      : {
        kind: 'VALID',
        evidence: {
          activationAt: input.correctionId === 'corr-1' ? '2026-12-21T00:00:05.000Z' : '2026-12-21T00:00:06.000Z',
        },
      },
  });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'INVALID', reason: 'activation.changed' });
  assert.equal(h.calls.length, 4);
});

test('终批期间本地末变：前后比对拒 INVALID changed', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: () => {
      if (h.calls.length === 4) revokeReceipt(h.fx, h.issued.receiptId);
      return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
    },
  });
  assert.deepEqual(await h.aggregator.aggregate(DEC_SCOPE, h.input),
    { kind: 'INVALID', reason: 'changed' });
  assert.equal(h.calls.length, 4);
});

test('终批异常：原样上抛，不产 ACTIVE', async () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const h = makeHarness({
    corrections: [{ id: 'corr-1' }, { id: 'corr-2', clinical: clinical2 }],
    activation: () => {
      if (h.calls.length > 2) throw new Error('batch-boom');
      return { kind: 'VALID', evidence: { activationAt: '2026-12-21T00:00:05.000Z' } };
    },
  });
  await assert.rejects(h.aggregator.aggregate(DEC_SCOPE, h.input), /batch-boom/);
  assert.equal(h.calls.length, 4);
});

test('单案不发终批：保持单次调用契约', async () => {
  const h = makeHarness();
  const verdict = await h.aggregator.aggregate(DEC_SCOPE, h.input);
  assert.ok(verdict.kind === 'ACTIVE', JSON.stringify(verdict));
  assert.equal(h.calls.length, 1);
});
