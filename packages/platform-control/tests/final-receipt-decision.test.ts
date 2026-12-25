/** DEC1B FinalReceipt 与普通决策原件真实绑定/重放只核（真生产入口 + 内存底层连接桩）：
 *  同事务绑定、失败整单回滚（links 随事务回滚）、错误注入、重放只核不补挂不改挂、动态撤回与
 *  回执有效只读查证、越域/空值/时序/兼容。合成夹具，不连任何 PG。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HTTP_FINAL_RECEIPT_FIXTURE as FX, installFinalReceiptPgMock } from './final-receipt-pg-fixture.js';

const pgMock = await installFinalReceiptPgMock();
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { verifyExplicitDecisionReceiptLinkReplay } = await import('../src/delivery/explicit-decision-receipt-link.js');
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
  provenanceOf: (query: { runId: string; reviewAttemptId: string }) => ({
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

const decTarget = (overrides: Record<string, unknown> = {}) => ({
  objectType: 'artifact', businessObjectId: 'art-1', version: 'v1', revision: 1, sha256: SHA, ...overrides,
});
const decisionInput = (overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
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

const seedDecision = (
  fx: Fx,
  overrides: Record<string, unknown> = {},
  scope: Record<string, string> = DEC_SCOPE,
  trusted: Record<string, string> = DEC_TRUSTED,
) => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as { transaction<T>(fn: () => T): T }).transaction(() =>
    store.appendDecision(scope as never, decisionInput(overrides) as never, trusted as never));
};
const retractSeed = (fx: Fx, evidenceId = 'ev-1') => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as { transaction<T>(fn: () => T): T }).transaction(() => store.retractDecision(
    DEC_SCOPE as never,
    {
      evidenceId: 'ev-2', idempotencyKey: 'idem-2', retractsEvidenceId: evidenceId,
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
const throwsPlatform = (code: string) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal((error as { code?: unknown }).code, code);
  return true;
};
const issueWith = (fx: Fx, patch: Record<string, unknown> = {}, ...trustedArg: [unknown?]) => {
  const { service } = systemOf(fx);
  const trusted = trustedArg.length === 0 ? TRUSTED : trustedArg[0];
  return service.issueFinalReceipt(requestOf(patch) as never, trusted as never);
};
const expectZeroWrites = (fx: Fx) => {
  assert.equal(fx.state.receipts.size, 0);
  assert.equal(fx.state.allocations.length, 0);
  assert.equal(fx.state.outbox.length, 0);
  assert.equal(fx.state.links.length, 0);
  assert.equal(fx.state.txDepth, 0);
};

test('DEC1B-PG 有ID生产签发：同事务绑定后提交；事务内锁读链接；动态撤回/回执撤回后不可用', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  assert.equal(issued.replayed, false);
  assert.equal(fx.state.links.length, 1);
  assert.deepEqual(fx.state.links[0], {
    evidence_id: 'ev-1', receipt_id: issued.receiptId, tenant_id: ORG, project_id: 'P1',
    org_id: ORG, region_id: 'CN', run_id: 'run-p1', artifact_id: 'art-1', artifact_version: 'v1',
    artifact_revision: 1, artifact_sha256: SHA, bound_by: 'operator1', bound_at: FX.now,
  });
  const store = createExplicitDecisionStore(fx.db as never);
  const tx = fx.db as { transaction<T>(fn: () => T): T };
  const linked = tx.transaction(() => store.getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'));
  assert.equal(linked?.receiptId, issued.receiptId);
  const cross = tx.transaction(() => store.getReceiptLinkByEvidence(
    { ...DEC_SCOPE, tenantId: 'ORG2' } as never, 'ev-1',
  ));
  assert.equal(cross, undefined);
  retractSeed(fx);
  const afterRetract = tx.transaction(() => store.getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'));
  assert.equal(afterRetract, undefined);
  // 回执撤回后 get 动态回执有效只读查证 → undefined。
  const fx2 = makeFixture();
  seedDecision(fx2);
  const issued2 = issueWith(fx2, { evidenceId: 'ev-1' });
  const { service } = systemOf(fx2);
  service.revokeFinalReceipt(issued2.receiptId, {
    actor: 'operator1', reason: 'qc-finding', authorization: () => true,
  });
  const store2 = createExplicitDecisionStore(fx2.db as never);
  const afterRevoke = (fx2.db as { transaction<T>(fn: () => T): T }).transaction(() =>
    store2.getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'));
  assert.equal(afterRevoke, undefined);
});

test('DEC1B-PG 重放只核：同 ID 成功且不重复；缺原挂/异 ID/决策撤回/回执撤回一律拒且不补挂不改挂', () => {
  // 同 ID 重放：只核原挂，不新增写入。
  const ok = makeFixture();
  seedDecision(ok);
  const first = issueWith(ok, { evidenceId: 'ev-1' });
  const replay = issueWith(ok, { evidenceId: 'ev-1' });
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, first.receiptId);
  assert.equal(ok.state.links.length, 1);
  assert.equal(ok.state.receiptWrites.length, 1);
  // 原无 ID 回执重放加 ID → 缺原挂，拒且不补挂。
  const missing = makeFixture();
  seedDecision(missing);
  issueWith(missing);
  assert.throws(() => issueWith(missing, { evidenceId: 'ev-1' }), throwsPlatform('EXPLICIT_DECISION_CONFLICT'));
  assert.equal(missing.state.links.length, 0);
  // 异 ID 重放 → 拒且不改挂。
  const other = makeFixture();
  seedDecision(other);
  seedDecision(other, { evidenceId: 'ev-2', idempotencyKey: 'idem-2' });
  issueWith(other, { evidenceId: 'ev-1' });
  assert.throws(() => issueWith(other, { evidenceId: 'ev-2' }), throwsPlatform('EXPLICIT_DECISION_CONFLICT'));
  assert.equal(other.state.links.length, 1);
  assert.equal(other.state.links[0]?.evidence_id, 'ev-1');
  // 决策撤回后重放 → 拒。
  const retracted = makeFixture();
  seedDecision(retracted);
  issueWith(retracted, { evidenceId: 'ev-1' });
  retractSeed(retracted);
  assert.throws(() => issueWith(retracted, { evidenceId: 'ev-1' }), throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'));
  assert.equal(retracted.state.links.length, 1);
  // 回执撤回后重放 → 拒。
  const revoked = makeFixture();
  seedDecision(revoked);
  const r = issueWith(revoked, { evidenceId: 'ev-1' });
  systemOf(revoked).service.revokeFinalReceipt(r.receiptId, {
    actor: 'operator1', reason: 'withdrawn', authorization: () => true,
  });
  assert.throws(() => issueWith(revoked, { evidenceId: 'ev-1' }), throwsPlatform('FINAL_RECEIPT_CONFLICT'));
  assert.equal(revoked.state.links.length, 1);
});

test('DEC1B-PG 严格可选与受信主体域：缺/空/越域 trusted 与非法 evidenceId 一律拒且零写', () => {
  const badTrusted: unknown[] = [
    undefined,
    { actorId: '', orgId: ORG, regionId: 'CN' },
    { actorId: '   ', orgId: ORG, regionId: 'CN' },
    { actorId: 'operator1', orgId: 'ORG2', regionId: 'CN' },
    { actorId: 'operator1', orgId: ORG, regionId: 'EU' },
    { actorId: 'operator1', orgId: ORG },
  ];
  for (const trusted of badTrusted) {
    const fx = makeFixture();
    seedDecision(fx);
    assert.throws(() => issueWith(fx, { evidenceId: 'ev-1' }, trusted), throwsPlatform('FINAL_RECEIPT_INVALID'));
    expectZeroWrites(fx);
  }
  for (const bad of ['', '  ', ' ev-1', 'ev-1 ', null, 1, {}, true]) {
    const fx = makeFixture();
    seedDecision(fx);
    assert.throws(() => issueWith(fx, { evidenceId: bad }), throwsPlatform('FINAL_RECEIPT_INVALID'));
    expectZeroWrites(fx);
  }
  // 无 ID 请求不需要 trusted。
  const fx = makeFixture();
  const issued = issueWith(fx, {}, undefined);
  assert.equal(issued.replayed, false);
  assert.equal(fx.state.links.length, 0);
});

test('DEC1B-PG 时序/出站合同：boundAt 早于 observedAt、outbox 晚于签发、缺 recorded outbox 一律拒并回滚', () => {
  // observedAt 晚于签发时刻。
  const lateObserved = makeFixture();
  seedDecision(
    lateObserved,
    { observedAt: '2026-12-22T00:00:00.001Z' },
    DEC_SCOPE,
    { ...DEC_TRUSTED, now: '2026-12-22T01:00:00.000Z' },
  );
  assert.throws(() => issueWith(lateObserved, { evidenceId: 'ev-1' }), throwsPlatform('EXPLICIT_DECISION_INVALID'));
  expectZeroWrites(lateObserved);
  // outbox 入账时刻晚于签发时刻。
  const lateOutbox = makeFixture();
  seedDecision(
    lateOutbox,
    {},
    DEC_SCOPE,
    { ...DEC_TRUSTED, now: '2026-12-22T02:00:00.000Z' },
  );
  assert.throws(() => issueWith(lateOutbox, { evidenceId: 'ev-1' }), throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'));
  expectZeroWrites(lateOutbox);
  // 缺 recorded outbox。
  const noOutbox = makeFixture();
  seedDecision(noOutbox);
  noOutbox.state.decisionOutbox.splice(0, noOutbox.state.decisionOutbox.length);
  assert.throws(() => issueWith(noOutbox, { evidenceId: 'ev-1' }), throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'));
  expectZeroWrites(noOutbox);
});

test('DEC1B-PG 错误注入与事务回滚：链接插入失败整单回滚（含 links 快照）；决策出站失败不留决策', () => {
  const fx = makeFixture({ failLinkInsert: true });
  seedDecision(fx);
  assert.throws(() => issueWith(fx, { evidenceId: 'ev-1' }), /simulated link insert failure/);
  expectZeroWrites(fx);
  assert.equal(fx.state.rollbacks >= 1, true);
  assert.equal(fx.state.decisions.length, 1);
  assert.equal(fx.state.decisionOutbox.length, 1);
  // 决策 recorded outbox 插入失败：决策与出站一起回滚，不留孤儿决策。
  const fx2 = makeFixture({ failDecisionOutboxInsert: true });
  assert.throws(() => seedDecision(fx2), /simulated decision outbox insert failure/);
  assert.equal(fx2.state.decisions.length, 0);
  assert.equal(fx2.state.decisionOutbox.length, 0);
  assert.equal(fx2.state.rollbacks >= 1, true);
});

test('DEC1B-PG 重放只核验证器要求同事务锁读：脱离事务拒；既有链接/跨域/错目标均拒', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx, { evidenceId: 'ev-1' });
  const row = fx.state.links[0] as Record<string, unknown>;
  const input = {
    evidenceId: 'ev-1', receiptId: issued.receiptId, runId: 'run-p1', artifactId: 'art-1',
    version: 'v1', revision: 1, sha256: SHA, boundAt: row.bound_at as string,
  };
  assert.throws(
    () => verifyExplicitDecisionReceiptLinkReplay(fx.db as never, DEC_SCOPE as never, input),
    throwsPlatform('EXPLICIT_DECISION_INVALID'),
  );
  const tx = fx.db as { transaction<T>(fn: () => T): T };
  const verified = tx.transaction(() =>
    verifyExplicitDecisionReceiptLinkReplay(fx.db as never, DEC_SCOPE as never, input));
  assert.equal(verified.receiptId, issued.receiptId);
  // 跨域/缺挂/错版/错 sha：拒绝（跨域在回执有效性与决策可见性两层都 fail-closed）。
  assert.throws(
    () => tx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      fx.db as never, { ...DEC_SCOPE, regionId: 'EU' } as never, input,
    )),
    (error: unknown) => {
      assert.ok(error instanceof PlatformError);
      const code = (error as { code?: unknown }).code;
      assert.ok(code === 'EXPLICIT_DECISION_NOT_ELIGIBLE' || code === 'EXPLICIT_DECISION_NOT_FOUND');
      return true;
    },
  );
  assert.throws(
    () => tx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      fx.db as never, DEC_SCOPE as never, { ...input, receiptId: 'rcpt-other' },
    )),
    throwsPlatform('EXPLICIT_DECISION_NOT_FOUND'),
  );
  assert.throws(
    () => tx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      fx.db as never, DEC_SCOPE as never, { ...input, version: 'v2' },
    )),
    throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'),
  );
  assert.throws(
    () => tx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      fx.db as never, DEC_SCOPE as never, { ...input, revision: 2 },
    )),
    throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'),
  );
});

test('DEC1B-PG 兼容：无 ID 生产签发/重放不读写决策、不写链接；旧回执摘要与幂等键不变', () => {
  const fx = makeFixture();
  seedDecision(fx);
  const issued = issueWith(fx);
  assert.equal(issued.replayed, false);
  assert.equal(fx.state.links.length, 0);
  assert.equal(fx.state.decisions.length, 1);
  assert.equal(fx.state.decisionOutbox.length, 1);
  const replay = issueWith(fx);
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, issued.receiptId);
  assert.equal(replay.receiptDigest, issued.receiptDigest);
  assert.equal(fx.state.links.length, 0);
  assert.equal(fx.state.receiptWrites.length, 1);
});

test('DEC1B2 三入口共用 recorded outbox 与时序：缺/迟到/倒挂拒、同毫秒与 ACK 后兼容、读取事务外可用', () => {
  const baseInput = (receiptId: string) => ({
    evidenceId: 'ev-1', receiptId, runId: 'run-p1', artifactId: 'art-1',
    version: 'v1', revision: 1, sha256: SHA, boundAt: FX.now,
  });
  // 缺 recorded outbox：重放拒、读取 undefined、原挂不变（不补挂/不改挂）。
  const missing = makeFixture();
  seedDecision(missing);
  const missingIssued = issueWith(missing, { evidenceId: 'ev-1' });
  missing.state.decisionOutbox.splice(0, missing.state.decisionOutbox.length);
  const missingTx = missing.db as { transaction<T>(fn: () => T): T };
  assert.throws(
    () => missingTx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      missing.db as never, DEC_SCOPE as never, baseInput(missingIssued.receiptId),
    )),
    throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'),
  );
  assert.equal(
    createExplicitDecisionStore(missing.db as never).getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'),
    undefined,
  );
  assert.equal(missing.state.links.length, 1);
  // outbox 入账时刻晚于真实签发时刻：重放拒、读取 undefined。
  const lateOutbox = makeFixture();
  seedDecision(lateOutbox);
  const lateOutboxIssued = issueWith(lateOutbox, { evidenceId: 'ev-1' });
  (lateOutbox.state.decisionOutbox[0] as Record<string, unknown>).created_at = '2026-12-23T00:00:00.000Z';
  const lateOutboxTx = lateOutbox.db as { transaction<T>(fn: () => T): T };
  assert.throws(
    () => lateOutboxTx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      lateOutbox.db as never, DEC_SCOPE as never, baseInput(lateOutboxIssued.receiptId),
    )),
    throwsPlatform('EXPLICIT_DECISION_NOT_ELIGIBLE'),
  );
  assert.equal(
    createExplicitDecisionStore(lateOutbox.db as never).getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'),
    undefined,
  );
  // 决策 observedAt 晚于真实签发时刻（倒挂）：重放拒、读取 undefined。
  const inverted = makeFixture();
  seedDecision(inverted);
  const invertedIssued = issueWith(inverted, { evidenceId: 'ev-1' });
  (inverted.state.decisions[0] as Record<string, unknown>).observed_at = '2026-12-22T00:00:00.001Z';
  const invertedTx = inverted.db as { transaction<T>(fn: () => T): T };
  assert.throws(
    () => invertedTx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      inverted.db as never, DEC_SCOPE as never, baseInput(invertedIssued.receiptId),
    )),
    throwsPlatform('EXPLICIT_DECISION_INVALID'),
  );
  assert.equal(
    createExplicitDecisionStore(inverted.db as never).getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1'),
    undefined,
  );
  // 同毫秒允许：observedAt、outbox 入账与真实签发时刻相同仍可绑定并读取。
  const same = makeFixture();
  seedDecision(same, { observedAt: FX.now }, DEC_SCOPE, { ...DEC_TRUSTED, now: FX.now });
  const sameIssued = issueWith(same, { evidenceId: 'ev-1' });
  assert.equal(
    createExplicitDecisionStore(same.db as never).getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1')?.receiptId,
    sameIssued.receiptId,
  );
  // ACK 后兼容：recorded outbox 置为 DELIVERED 后读取（事务外）、事务内重放、签发重放仍通过，不新增链接。
  const ack = makeFixture();
  seedDecision(ack);
  const ackIssued = issueWith(ack, { evidenceId: 'ev-1' });
  const ackRow = ack.state.decisionOutbox[0] as Record<string, unknown>;
  ackRow.state = 'DELIVERED';
  ackRow.delivered_at = '2026-12-21T00:00:02.000Z';
  assert.equal(
    createExplicitDecisionStore(ack.db as never).getReceiptLinkByEvidence(DEC_SCOPE as never, 'ev-1')?.receiptId,
    ackIssued.receiptId,
  );
  const ackTx = ack.db as { transaction<T>(fn: () => T): T };
  assert.equal(
    ackTx.transaction(() => verifyExplicitDecisionReceiptLinkReplay(
      ack.db as never, DEC_SCOPE as never, baseInput(ackIssued.receiptId),
    )).receiptId,
    ackIssued.receiptId,
  );
  const ackReplay = issueWith(ack, { evidenceId: 'ev-1' });
  assert.equal(ackReplay.replayed, true);
  assert.equal(ackReplay.receiptId, ackIssued.receiptId);
  assert.equal(ack.state.links.length, 1);
  assert.equal(ack.state.receiptWrites.length, 1);
});
