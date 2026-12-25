/** EL13S3C1 学习侧权威反查（真实 get 配内存连接桩）：有关联动态复核 VALID、严格查无 NO_ASSOCIATION、
 *  错域/查无回执/撤回/错挂/知识三元组不符一律 INVALID 不退无关联、坏行 UNAVAILABLE、全程零写。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HTTP_FINAL_RECEIPT_FIXTURE as FX, installFinalReceiptPgMock } from './final-receipt-pg-fixture.js';

const pgMock = await installFinalReceiptPgMock();
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { lookupLearningReceiptAuthority } = await import('../src/collaboration/learning-receipt-authority.js');
const { PlatformError } = await import('../src/registry.js');
pgMock.assertNoRealPgConnectionLoads();

const SHA = FX.sha;
const SNAP = FX.snap;
const ORG = FX.org;
const DIGEST_G = 'c'.repeat(64);
const DIGEST_K = 'd'.repeat(64);
const DIGEST_I = 'e'.repeat(64);
const DEC_SCOPE = { tenantId: ORG, projectId: 'P1', orgId: ORG, regionId: 'CN' };
const DEC_TRUSTED = { actorId: 'operator1', roleId: 'clinician', now: '2026-12-21T00:00:01.000Z' };
const TRUSTED = { actorId: 'operator1', orgId: ORG, regionId: 'CN' };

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
  digests: { guidance: DIGEST_G, knowledgeManifest: DIGEST_K, input: DIGEST_I },
  eligibility: { frozenAt: FX.now, snapshotDigest: SNAP },
  consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  producer: { roleId: 'clinical.dm', modelId: 'm-1' },
  ...patch,
});

const decTarget = () => ({ objectType: 'artifact', businessObjectId: 'art-1', version: 'v1', revision: 1, sha256: SHA });
const decisionInput = () => ({
  schemaVersion: 'decision-evidence/v1',
  evidenceId: 'ev-1',
  idempotencyKey: 'idem-1',
  runId: 'run-p1',
  projectId: 'P1',
  scenarioId: 'S1',
  target: decTarget(),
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

type Fx = {
  store: unknown;
  db: unknown;
  state: {
    receipts: Map<string, Record<string, unknown>>;
    allocations: unknown[][];
    outbox: unknown[][];
    receiptWrites: unknown[][];
    decisions: Array<Record<string, unknown>>;
    decisionOutbox: Array<Record<string, unknown>>;
    links: Array<Record<string, unknown>>;
    prepares: number;
    rollbacks: number;
    txDepth: number;
  };
};

const makeFixture = (options: Record<string, unknown> = {}): Fx =>
  pgMock.createFixture(options as never) as unknown as Fx;

const seedDecision = (fx: Fx) => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as { transaction<T>(fn: () => T): T }).transaction(() =>
    store.appendDecision(DEC_SCOPE as never, decisionInput() as never, DEC_TRUSTED as never));
};
const retractSeed = (fx: Fx) => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as { transaction<T>(fn: () => T): T }).transaction(() => store.retractDecision(
    DEC_SCOPE as never,
    {
      evidenceId: 'ev-2', idempotencyKey: 'idem-2', retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-21T00:30:00.000Z', sourceEventId: 'src-2',
    } as never,
    { actorId: 'operator1', roleId: 'clinician', now: '2026-12-21T00:30:01.000Z' } as never,
  ));
};
const systemOf = (fx: Fx) => createFinalReceiptProductionSystem({
  store: fx.store as never,
  db: fx.db as never,
  sources: sources() as never,
  now: () => FX.now,
});
const issueWith = (fx: Fx, patch: Record<string, unknown> = {}) => {
  const { service } = systemOf(fx);
  return service.issueFinalReceipt(requestOf(patch) as never, TRUSTED as never);
};

const writeCountersOf = (fx: Fx) => ({
  receipts: fx.state.receipts.size,
  allocations: fx.state.allocations.length,
  outbox: fx.state.outbox.length,
  receiptWrites: fx.state.receiptWrites.length,
  links: fx.state.links.length,
  txDepth: fx.state.txDepth,
});

const lookupInput = (receiptId: string, overrides: Record<string, unknown> = {}) => ({
  receiptId, runId: 'run-p1', artifactId: 'art-1', version: 'v1', revision: 1, sha256: SHA,
  knowledge: { entryId: 'kn-1', revision: 2, contentDigest: SNAP },
  ...overrides,
});
const lookup = (fx: Fx, scope: unknown, input: unknown) =>
  (fx.db as { transaction<T>(fn: () => T): T }).transaction(() =>
    lookupLearningReceiptAuthority(fx.db as never, scope as never, input as never));
const assertZeroWrites = (fx: Fx, before: ReturnType<typeof writeCountersOf>) =>
  assert.deepEqual(writeCountersOf(fx), before);

test('有关联：动态复核 VALID 且零写', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  assert.equal(fx.state.links.length, 1);
  const before = writeCountersOf(fx);
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId));
  assert.equal(verdict.kind, 'VALID');
  assert.ok(verdict.kind === 'VALID');
  assert.equal(verdict.link.receiptId, issued.receiptId);
  assert.equal(verdict.link.evidenceId, 'ev-1');
  assert.deepEqual(verdict.knowledge, { entryId: 'kn-1', revision: 2, contentDigest: SNAP });
  assertZeroWrites(fx, before);
});

test('严格查无且回执真实同域：NO_ASSOCIATION 且零写', () => {
  const fx = makeFixture();
  const issued = issueWith(fx);
  assert.equal(fx.state.links.length, 0);
  const before = writeCountersOf(fx);
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId));
  assert.deepEqual(verdict, { kind: 'NO_ASSOCIATION' });
  assertZeroWrites(fx, before);
});

test('查无回执不退无关联：INVALID receipt.missing', () => {
  const fx = makeFixture();
  const verdict = lookup(fx, DEC_SCOPE, lookupInput('receipt-none'));
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'receipt.missing');
});

test('错域不走无关联：跨租户/跨组织均 INVALID 且零写', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const before = writeCountersOf(fx);
  for (const scope of [
    { ...DEC_SCOPE, tenantId: 'ORG2' },
    { ...DEC_SCOPE, orgId: 'ORG2' },
    { ...DEC_SCOPE, regionId: 'EU' },
  ]) {
    const verdict = lookup(fx, scope, lookupInput(issued.receiptId));
    assert.ok(verdict.kind === 'INVALID', `expected INVALID under ${JSON.stringify(scope)}`);
  }
  assertZeroWrites(fx, before);
});

test('决策撤回：get 动态复核失效 → INVALID link.stale 不退无关联', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  retractSeed(fx);
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId));
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'link.stale');
});

test('回执撤销：INVALID receipt.state 不退无关联', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  systemOf(fx).service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator1', reason: 'qc-finding', authorization: () => true,
  });
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId));
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'receipt.state');
});

test('错挂：绑定键与选中回执不一致 → INVALID link.target', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId, { version: 'v2' }));
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'link.target');
});

test('历史知识三元组不符 → INVALID knowledge.mismatch', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const verdict = lookup(fx, DEC_SCOPE,
    lookupInput(issued.receiptId, { knowledge: { entryId: 'kn-9', revision: 2, contentDigest: SNAP } }));
  assert.ok(verdict.kind === 'INVALID' && verdict.reason === 'knowledge.mismatch');
});

test('坏行：绑定行损坏 → UNAVAILABLE 不退无关联', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const link = fx.state.links[0]!;
  link.artifact_revision = 'corrupted';
  const verdict = lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId));
  assert.equal(verdict.kind, 'UNAVAILABLE');
});

test('缺事务：调用方契约错 → EXPLICIT_DECISION_INVALID（不产 verdict）', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  assert.throws(() => lookupLearningReceiptAuthority(fx.db as never, DEC_SCOPE as never, lookupInput(issued.receiptId) as never),
    (error: unknown) => error instanceof PlatformError && error.code === 'EXPLICIT_DECISION_INVALID');
});

test('输入形状错：封闭键校验拒绝且零写', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const before = writeCountersOf(fx);
  assert.throws(() => lookup(fx, DEC_SCOPE, { receiptId: issued.receiptId }),
    (error: unknown) => error instanceof PlatformError && error.code === 'EXPLICIT_DECISION_INVALID');
  assert.throws(() => lookup(fx, DEC_SCOPE, lookupInput(issued.receiptId, { extra: 1 })),
    (error: unknown) => error instanceof PlatformError && error.code === 'EXPLICIT_DECISION_INVALID');
  assertZeroWrites(fx, before);
});
