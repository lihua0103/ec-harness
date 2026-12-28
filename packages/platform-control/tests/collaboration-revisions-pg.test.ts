/** EL-04 PG 合同（隔离实例；不可用整段 skip；本轮只写不跑）：
 *  el-04-collaboration.sql 真实建表/幂等重放；collaboration_revisions 幂等+主键+覆盖拒绝；
 *  review_attempts 幂等/CAS 替代/旧 attempt 写拒绝；write_reservations 并发占位/围栏/对账隔离；
 *  生产服务经 PG 仓库真实落 collaboration_revisions/review_attempts 并可跨实例重放。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import {
  collaborationRevisionGet,
  collaborationRevisionInsert,
  collaborationRevisionListByPlan,
  collaborationRevisionMaxRevision,
  collaborationRevisionUpdatePayload,
  collaborationRevisionFindReviewOutcome,
  reviewAttemptCurrentFence,
  reviewAttemptGet,
  reviewAttemptInsert,
  reviewAttemptListByIdentity,
  reviewAttemptSupersede,
  reviewAttemptUpdateState,
  writeReservationGetByIdempotencyKey,
  writeReservationInsert,
  writeReservationListForTarget,
  type CollaborationRevisionRow,
  type ReviewAttemptRow,
  type WriteReservationRow,
} from '../src/pg/store/collaboration-revisions.js';
import { PlatformError } from '../src/registry.js';
import { InMemoryDeliveryFinalReceiptStore } from '../src/delivery/final-receipt-store.js';
import { PgWriteReservationStore } from '../src/collaboration/write-reservation.js';
import {
  createProductionRevisionService,
  type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';
import type { ReceiptScope } from '../src/delivery/final-receipt.js';
import type { RevisionPlanInput, TrustedRoleClaim } from '../src/collaboration/revision-service.js';

const NOW = '2026-12-22T00:00:00.000Z';
const SHA = (c: string) => c.repeat(64);
const EL04_SQL = readFileSync(fileURLToPath(new URL('../pg/migrations/el-04-collaboration.sql', import.meta.url)), 'utf8');

const assertCode = (fn: () => unknown, code: string): void => {
  try {
    fn();
  } catch (error) {
    if (error instanceof PlatformError && error.code === code) return;
    throw new Error(`expected PlatformError ${code}, got: ${String(error)}`);
  }
  throw new Error(`expected PlatformError ${code}, but nothing thrown`);
};

let conn: PgConnection | undefined;
const pg = (t: TestContext): PgConnection => {
  if (conn !== undefined) return conn;
  try {
    const url = openFixtureSchemaUrl(t, 'el04', { schemaFiles: ['control-schema.sql'] });
    const connection = new PgConnection(url);
    connection.exec(EL04_SQL);
    connection.exec(EL04_SQL); // 幂等可重放
    conn = connection;
  } catch (error) {
    t.skip(`隔离 PG 不可用，跳过 PG 合同段：${(error as Error).message.slice(0, 200)}`);
  }
  return conn as PgConnection;
};

const revisionRow = (overrides: Partial<CollaborationRevisionRow> = {}): CollaborationRevisionRow => ({
  planId: 'plan-pg-1', tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1',
  revision: 1, idempotencyKey: 'rev-key-1', receiptId: 'receipt-1', receiptType: 'draft', stage: 'DRAFTED',
  attemptId: 'attempt-1', artifactPath: 'workspace/run-1/revisions/1/draft.xlsx', artifactSha256: SHA('a'),
  parentReceiptId: null, fenceToken: 'fence-1', payload: '{"schemaVersion":"x"}', createdAt: NOW, ...overrides,
});

const attemptRow = (overrides: Partial<ReviewAttemptRow> = {}): ReviewAttemptRow => ({
  attemptId: 'attempt-1', planId: 'plan-pg-1', tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1',
  formationId: 'formation-1', idempotencyKey: 'attempt-key-1', state: 'FROZEN',
  stagingDir: 'workspace/run-1/attempts/attempt-1/staging', reservationKey: 'attempt:attempt-1',
  fenceToken: 'fence-1', fenceEpoch: 1, supersededByAttemptId: null, closeReason: null, createdAt: NOW, closedAt: null,
  ...overrides,
});

const reservationRow = (overrides: Partial<WriteReservationRow> = {}): WriteReservationRow => ({
  reservationId: 'res-1', idempotencyKey: 'res-key-1', artifactKey: null,
  targetKey: 'workspace/run-1/revisions/1/dvp.xlsx', relativePath: 'workspace/run-1/revisions/1/dvp.xlsx',
  owner: 'owner-1', attemptId: 'attempt-1', revision: 1, leaseExpiresAt: '2026-12-22T01:00:00.000Z',
  fenceToken: 'fence-1', fenceEpoch: 1, expectedDigest: { sha256: SHA('a'), sizeBytes: 10 }, actualDigest: null,
  state: 'RESERVED', reason: null, createdAt: NOW, updatedAt: NOW, ...overrides,
});

test('PG：el-04 迁移幂等建表（三表 + 索引在场）', (t) => {
  const c = pg(t);
  for (const table of ['collaboration_revisions', 'write_reservations', 'review_attempts']) {
    const row = c.prepare('SELECT to_regclass(?) AS oid').get(table) as { oid?: string | null };
    assert.ok(row.oid != null, `missing table ${table}`);
  }
});

test('PG：collaboration_revisions 幂等重放/同键异内容拒绝/同修订覆盖拒绝/payload 更新', (t) => {
  const c = pg(t);
  const first = collaborationRevisionInsert(c, revisionRow());
  assert.equal(first.inserted, true);
  const replay = collaborationRevisionInsert(c, revisionRow());
  assert.equal(replay.replayed, true);
  assert.equal(replay.row.receiptId, 'receipt-1');
  assertCode(() => collaborationRevisionInsert(c, revisionRow({ artifactSha256: SHA('b') })), 'IDEMPOTENCY_KEY_REUSED');
  assertCode(
    () => collaborationRevisionInsert(c, revisionRow({ idempotencyKey: 'rev-key-2', receiptId: 'receipt-2' })),
    'REVISION_OVERWRITE_FORBIDDEN',
  );
  assert.equal(collaborationRevisionMaxRevision(c, { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 1);
  const updated = collaborationRevisionUpdatePayload(c, 'receipt-1', '{"schemaVersion":"y"}');
  assert.equal(updated.payload, '{"schemaVersion":"y"}');
  assert.equal(collaborationRevisionGet(c, { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }, 1)?.receiptId, 'receipt-1');
});

test('PG：review_attempts 幂等/CAS 替代/旧 attempt 写拒绝/围栏递增', (t) => {
  const c = pg(t);
  const inserted = reviewAttemptInsert(c, attemptRow());
  assert.equal(inserted.inserted, true);
  assert.equal(reviewAttemptInsert(c, attemptRow()).replayed, true);
  assert.equal(reviewAttemptCurrentFence(c, { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' })?.attemptId, 'attempt-1');
  const next = reviewAttemptInsert(c, attemptRow({ attemptId: 'attempt-2', planId: 'plan-pg-2', idempotencyKey: 'attempt-key-2', fenceToken: 'fence-2', fenceEpoch: 2 }));
  assert.equal(next.inserted, true);
  const superseded = reviewAttemptSupersede(c, {
    attemptId: 'attempt-1', supersededByAttemptId: 'attempt-2', closeReason: 'takeover', closedAt: NOW, state: 'ESCALATED',
  });
  assert.equal(superseded.supersededByAttemptId, 'attempt-2');
  assertCode(
    () => reviewAttemptSupersede(c, { attemptId: 'attempt-1', supersededByAttemptId: 'attempt-3', closeReason: 'again', closedAt: NOW }),
    'FENCE_STALE_WRITE_REJECTED',
  );
  assertCode(() => reviewAttemptUpdateState(c, 'attempt-1', 'DRAFTED'), 'FENCE_STALE_WRITE_REJECTED');
  assert.equal(reviewAttemptListByIdentity(c, { artifactId: 'artifact-1', tenantId: 'tenant-1' }).length, 2);
});

test('PG：write_reservations 幂等/同目标占位/围栏/对账隔离与补记事实', (t) => {
  const c = pg(t);
  const inserted = writeReservationInsert(c, reservationRow());
  assert.equal(inserted.inserted, true);
  assert.equal(writeReservationInsert(c, reservationRow()).replayed, true);
  assertCode(
    () => writeReservationInsert(c, reservationRow({ reservationId: 'res-2', idempotencyKey: 'res-key-2', owner: 'owner-2' })),
    'WRITE_RESERVED',
  );
  const second = writeReservationInsert(c, reservationRow({
    reservationId: 'res-3', idempotencyKey: 'res-key-3', targetKey: 'workspace/run-1/revisions/2/dvp.xlsx',
    relativePath: 'workspace/run-1/revisions/2/dvp.xlsx', fenceToken: 'fence-2', fenceEpoch: 2,
  }));
  assert.equal(second.inserted, true);
  assert.equal(writeReservationGetByIdempotencyKey(c, 'res-key-1')?.reservationId, 'res-1');
  assert.equal(writeReservationListForTarget(c, 'workspace/run-1/revisions/1/dvp.xlsx').length, 1);

  // 生产 PG 写预留存储：状态流转/旧围栏拒绝/崩溃对账
  const store = new PgWriteReservationStore({
    db: c, now: () => NOW, uuid: (() => { let n = 0; return () => `pg-res-${++n}`; })(),
  });
  const r1 = store.reserve({
    idempotencyKey: 'pg-key-1', relativePath: 'workspace/run-pg/revisions/1/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 1,
    expectedDigest: { sha256: SHA('c'), sizeBytes: 20 },
  });
  assert.equal(r1.state, 'RESERVED');
  store.beginWrite(r1.reservationId, r1.fenceToken);
  store.markWritten(r1.reservationId, r1.fenceToken, { sha256: SHA('c'), sizeBytes: 20 });
  store.commit(r1.reservationId, r1.fenceToken);
  const delivered = store.deliver(r1.reservationId);
  assert.equal(delivered.state, 'DELIVERED');
  // 崩溃对账：同摘要只补记 WRITE_FACT（不补签）
  const r2 = store.reserve({
    idempotencyKey: 'pg-key-2', relativePath: 'workspace/run-pg/revisions/2/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 2,
    expectedDigest: { sha256: SHA('d'), sizeBytes: 30 },
  });
  store.beginWrite(r2.reservationId, r2.fenceToken);
  const reconciled = store.reconcile(r2.reservationId, { sha256: SHA('d'), sizeBytes: 30 });
  assert.equal(reconciled.status, 'RECONCILED_AFTER_CRASH');
  // 写账事实合同（WriteFactRecord）：kind=WRITE_FACT，status 固定 RECONCILED_AFTER_CRASH（只补记不补签）。
  assert.equal(reconciled.fact?.kind, 'WRITE_FACT');
  assert.equal(reconciled.fact?.status, 'RECONCILED_AFTER_CRASH');
  assert.equal(reconciled.fact?.receiptIssued, false);
  assert.equal(reconciled.targetOverwritten, false);
  // 摘要不一致隔离：同路径再次预留一律 WRITE_RECONCILE_UNCERTAIN
  const r3 = store.reserve({
    idempotencyKey: 'pg-key-3', relativePath: 'workspace/run-pg/revisions/3/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 3,
    expectedDigest: { sha256: SHA('e'), sizeBytes: 40 },
  });
  const isolated = store.reconcile(r3.reservationId, { sha256: SHA('f'), sizeBytes: 40 });
  assert.equal(isolated.status, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(isolated.uncertainty?.targetOverwritten, false);
  assertCode(
    () => store.reserve({ idempotencyKey: 'pg-key-4', relativePath: 'workspace/run-pg/revisions/3/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 4 }),
    'WRITE_RECONCILE_UNCERTAIN',
  );
  // 旧 fenceToken 写者拒绝
  const r4 = store.reserve({
    idempotencyKey: 'pg-key-5', relativePath: 'workspace/run-pg/revisions/4/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 5,
    expectedDigest: { sha256: SHA('a'), sizeBytes: 10 },
  });
  const r5 = store.reserve({
    idempotencyKey: 'pg-key-6', relativePath: 'workspace/run-pg/revisions/5/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 6,
  });
  store.beginWrite(r5.reservationId, r5.fenceToken);
  store.markTerminal(r5.reservationId, 'REVOKED', 'revoked');
  const r5b = store.reserve({
    idempotencyKey: 'pg-key-7', relativePath: 'workspace/run-pg/revisions/5/dvp.xlsx', owner: 'owner-pg', attemptId: 'attempt-pg', revision: 7,
  });
  assertCode(() => store.beginWrite(r5.reservationId, r5.fenceToken), 'FENCE_STALE_WRITE_REJECTED');
  assert.ok(r5b.fenceEpoch > r5.fenceEpoch);
  assert.ok(r4.fenceEpoch > 0);
});

test('PG：生产协作修订服务全链真实写入 collaboration_revisions/review_attempts，证据查询同版 attempt+sha', (t) => {
  const c = pg(t);
  const receiptStore = new InMemoryDeliveryFinalReceiptStore();
  const audits: Array<{ actor: string; action: string; target: string }> = [];
  const store: RevisionProductionStore = {
    db: c,
    transaction: <T>(fn: () => T): T => c.transaction(fn),
    audit(actor, action, target) { audits.push({ actor, action, target }); },
    deliveryRevisionAllocateMax: (identity) => receiptStore.deliveryRevisionAllocateMax(identity),
    deliveryFinalReceiptIssue: (input) => receiptStore.deliveryFinalReceiptIssue(input),
    deliveryFinalReceiptGet: (receiptId) => receiptStore.deliveryFinalReceiptGet(receiptId),
    deliveryFinalReceiptGetByIdempotencyKey: (key) => receiptStore.deliveryFinalReceiptGetByIdempotencyKey(key),
    deliveryFinalReceiptLatestByArtifact: (identity) => receiptStore.deliveryFinalReceiptLatestByArtifact(identity),
    deliveryFinalReceiptTransition: (receiptId, change) => receiptStore.deliveryFinalReceiptTransition(receiptId, change),
    deliveryEligibilityAppend: (row) => receiptStore.deliveryEligibilityAppend(row),
    deliveryOutboxAppend: (row) => receiptStore.deliveryOutboxAppend(row),
  };
  const now = () => NOW;
  let seq = 0;
  const scope: ReceiptScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-pg', sceneId: 'scene-1', formationVersion: '1.0.0' };
  const lead: TrustedRoleClaim = { actorId: 'lead-pg', roleId: 'dm-lead', trustedSource: 'server' };
  const integrator: TrustedRoleClaim = { actorId: 'int-pg', roleId: 'dm-integrator', trustedSource: 'server' };
  const qc: TrustedRoleClaim = { actorId: 'qc-pg', roleId: 'dm-qc', trustedSource: 'server' };
  const contributor: TrustedRoleClaim = { actorId: 'dm-pg', roleId: 'dm-dm', trustedSource: 'server' };
  const input: RevisionPlanInput = {
    planId: 'plan-pg-service', scope, tenantId: 'tenant-pg', projectId: 'proj-pg', artifactId: 'artifact-pg',
    formationId: 'formation-pg', reviewAttemptId: 'attempt-pg-service', producerRunId: 'run-pg-service', modelId: 'model-1',
    roles: { leadRoleId: 'dm-lead', integratorRoleId: 'dm-integrator', qcRoleId: 'dm-qc', contributorRoleIds: ['dm-dm'], projectOwnerRoleId: 'owner' },
    snapshotDigest: SHA('b'), digests: { guidance: SHA('c'), knowledgeManifest: SHA('d'), input: SHA('e') },
  };
  const service = createProductionRevisionService({ store, now, uuid: () => `pg-uuid-${++seq}` });
  service.createPlan(input);
  assert.equal(reviewAttemptGet(c, 'attempt-pg-service')?.state, 'FROZEN');
  const draft = service.submitDraft('plan-pg-service', {
    ...lead, idempotencyKey: 'draft-pg', relativePath: 'workspace/run-pg-service/revisions/1/draft.xlsx',
    sha256: SHA('1'), sizeBytes: 11, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const contribution = service.addContribution('plan-pg-service', {
    ...contributor, idempotencyKey: 'c-pg', artifactRevision: draft.revision, artifactSha256: SHA('1'), reasonCode: 'r', comment: 'c',
  });
  const integrated = service.submitIntegration('plan-pg-service', {
    ...integrator, idempotencyKey: 'int-pg',
    artifact: { sha256: SHA('2'), sizeBytes: 12, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  const materialized = service.materialize('plan-pg-service', {
    ...lead, idempotencyKey: 'mat-pg',
    artifact: { sha256: SHA('2'), sizeBytes: 12, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: 'dvp.xlsx' },
  });
  service.openQc('plan-pg-service', {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA('2'), targetReceiptId: materialized.receipt.receiptId,
  });
  service.decideQc('plan-pg-service', { ...qc, idempotencyKey: 'qc-pg', decision: 'approve', reasonCode: 'ok' });
  assert.throws(() => service.issueFinalReceipt('plan-pg-service', { ...lead, idempotencyKey: 'final-pg' }), (error: unknown) => error instanceof PlatformError && error.code === 'FINAL_RECEIPT_INVALID');

  const rows = collaborationRevisionListByPlan(c, 'plan-pg-service');
  assert.deepEqual(rows.map((row) => row.receiptType), ['draft', 'integrated', 'revision', 'qc']);
  assert.deepEqual(rows.map((row) => row.revision), [1, 2, 3, 4]);
  assert.equal(rows[3].artifactSha256, SHA('2'));
  assert.ok(rows.every((row) => row.attemptId === 'attempt-pg-service'));
  assert.equal(reviewAttemptGet(c, 'attempt-pg-service')?.state, 'APPROVED');
  assert.ok(collaborationRevisionFindReviewOutcome(c, {
    tenantId: 'tenant-pg', projectId: 'proj-pg', artifactId: 'artifact-pg', reviewAttemptId: 'attempt-pg-service', sha256: SHA('2'),
  }) !== undefined);
  assert.ok(audits.some((a) => a.action === 'collaboration.revision.append'));
  assert.ok(audits.some((a) => a.action === 'collaboration.review-attempt.create'));

  // 新实例（跨重启）从 PG payload 重建并幂等重放
  const restarted = createProductionRevisionService({ store, now, uuid: () => `pg-uuid-r-${++seq}` });
  const replay = restarted.submitDraft('plan-pg-service', {
    ...lead, idempotencyKey: 'draft-pg', relativePath: 'workspace/run-pg-service/revisions/1/draft.xlsx',
    sha256: SHA('1'), sizeBytes: 11, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, integrated.revision - 1);
  assert.equal(collaborationRevisionListByPlan(c, 'plan-pg-service').length, 4);
});

test('PG：K3 资格按真实修订号落行、接管同事务撤旧资格+新快照/新资格并重载、QC 明确结论可查', (t) => {
  const c = pg(t);
  const receiptStore = new InMemoryDeliveryFinalReceiptStore();
  const elig: Array<{ revision: number; reviewAttemptId: string; state: string; supersededByAttempt: string | null; createdAt: string; snapshotDigest: string }> = [];
  const store: RevisionProductionStore & {
    deliveryEligibilityRevoke: (input: { tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string; revisions?: readonly number[]; supersededByAttempt: string | null; recheckedAt: string }) => number;
  } = {
    db: c,
    transaction: <T>(fn: () => T): T => c.transaction(fn),
    audit() {},
    deliveryRevisionAllocateMax: (identity) => receiptStore.deliveryRevisionAllocateMax(identity),
    deliveryFinalReceiptIssue: (input) => receiptStore.deliveryFinalReceiptIssue(input),
    deliveryFinalReceiptGet: (receiptId) => receiptStore.deliveryFinalReceiptGet(receiptId),
    deliveryFinalReceiptGetByIdempotencyKey: (key) => receiptStore.deliveryFinalReceiptGetByIdempotencyKey(key),
    deliveryFinalReceiptLatestByArtifact: (identity) => receiptStore.deliveryFinalReceiptLatestByArtifact(identity),
    deliveryFinalReceiptTransition: (receiptId, change) => receiptStore.deliveryFinalReceiptTransition(receiptId, change),
    deliveryEligibilityAppend: (row) => {
      const result = receiptStore.deliveryEligibilityAppend(row);
      if (result.appended) elig.push({
        revision: row.revision, reviewAttemptId: row.reviewAttemptId, state: row.state,
        supersededByAttempt: row.supersededByAttempt, createdAt: row.createdAt, snapshotDigest: row.snapshotDigest,
      });
      return result;
    },
    deliveryEligibilityRevoke: (input) => {
      let changed = 0;
      for (const row of elig) {
        if (row.reviewAttemptId !== input.reviewAttemptId || row.state !== 'ELIGIBLE') continue;
        if (input.revisions !== undefined && !input.revisions.includes(row.revision)) continue;
        row.state = 'REVOKED';
        row.supersededByAttempt = input.supersededByAttempt;
        changed += 1;
      }
      return changed;
    },
    deliveryOutboxAppend: (row) => receiptStore.deliveryOutboxAppend(row),
  };
  const tenantId = 'tenant-pg-k3';
  const projectId = 'proj-pg-k3';
  const artifactId = 'artifact-pg-k3';
  const scope: ReceiptScope = { orgId: 'org-1', regionId: 'region-1', projectId, sceneId: 'scene-1', formationVersion: '1.0.0' };
  const lead: TrustedRoleClaim = { actorId: 'lead-pg', roleId: 'dm-lead', trustedSource: 'server' };
  const integrator: TrustedRoleClaim = { actorId: 'int-pg', roleId: 'dm-integrator', trustedSource: 'server' };
  const qc: TrustedRoleClaim = { actorId: 'qc-pg', roleId: 'dm-qc', trustedSource: 'server' };
  const contributor: TrustedRoleClaim = { actorId: 'dm-pg', roleId: 'dm-dm', trustedSource: 'server' };
  let seq = 0;
  const service = createProductionRevisionService({ store, now: () => NOW, uuid: () => `k3-pg-${++seq}` });
  service.createPlan({
    planId: 'plan-pg-k3', scope, tenantId, projectId, artifactId,
    formationId: 'formation-pg-k3', reviewAttemptId: 'attempt-pg-k3', producerRunId: 'run-pg-k3', modelId: 'model-1',
    roles: { leadRoleId: 'dm-lead', integratorRoleId: 'dm-integrator', qcRoleId: 'dm-qc', contributorRoleIds: ['dm-dm'], projectOwnerRoleId: 'owner' },
    snapshotDigest: SHA('b'), digests: { guidance: SHA('c'), knowledgeManifest: SHA('d'), input: SHA('e') },
  });
  const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const draft = service.submitDraft('plan-pg-k3', {
    ...lead, idempotencyKey: 'draft-k3', relativePath: 'workspace/run-pg-k3/revisions/1/draft.xlsx', sha256: SHA('1'), sizeBytes: 11, mediaType: xlsx,
  });
  const c1 = service.addContribution('plan-pg-k3', {
    ...contributor, idempotencyKey: 'c-k3', artifactRevision: draft.revision, artifactSha256: SHA('1'), reasonCode: 'r', comment: 'c',
  });
  service.submitIntegration('plan-pg-k3', {
    ...integrator, idempotencyKey: 'int-k3',
    artifact: { sha256: SHA('2'), sizeBytes: 12, mediaType: xlsx, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  const mat = service.materialize('plan-pg-k3', {
    ...lead, idempotencyKey: 'mat-k3', artifact: { sha256: SHA('2'), sizeBytes: 12, mediaType: xlsx, fileName: 'dvp.xlsx' },
  });
  service.openQc('plan-pg-k3', { ...qc, targetRevision: mat.revision, targetSha256: SHA('2'), targetReceiptId: mat.receipt.receiptId });
  const decided = service.decideQc('plan-pg-k3', { ...qc, idempotencyKey: 'qc-k3', decision: 'approve', reasonCode: 'ok' });
  // K6：资格行落在真实物化版本 3（不是 QC 流水版本 4），另保留尝试起始行 1；AP 按确切物化 R=3 可查。
  assert.deepEqual(elig.map((row) => row.revision), [1, 3]);
  assert.ok(elig.every((row) => row.reviewAttemptId === 'attempt-pg-k3' && row.state === 'ELIGIBLE'));
  assert.equal(elig.some((row) => row.revision === 4), false);
  const materializedEligibility = elig.find((row) => row.revision === mat.revision);
  assert.ok(materializedEligibility !== undefined && materializedEligibility.revision === 3);
  assert.equal(materializedEligibility?.snapshotDigest, SHA('b'));
  // QC 明确结论可供 AP 查询：批准 + 目标版本/摘要/回执一致；错摘要不返回。
  const verdict = collaborationRevisionFindQcVerdict(c, {
    tenantId, projectId, artifactId, reviewAttemptId: 'attempt-pg-k3',
    targetRevision: mat.revision, targetSha256: SHA('2'),
  });
  assert.equal(verdict?.verdict, 'APPROVED');
  assert.equal(verdict?.targetRevision, mat.revision);
  assert.equal(verdict?.targetReceiptId, mat.receipt.receiptId);
  assert.equal(verdict?.receiptId, decided.receipt.receiptId);
  assert.equal(collaborationRevisionFindQcVerdict(c, {
    tenantId, projectId, artifactId, reviewAttemptId: 'attempt-pg-k3', targetRevision: mat.revision, targetSha256: SHA('3'),
  }), undefined);

  // 接管：同事务撤旧资格 + 新 plan/attempt/新资格；旧 attempt 的 QC 结论不再可查；新快照可跨实例重载。
  const next = service.takeover('plan-pg-k3', { actorId: 'owner-1', reasonCode: 'takeover', newReviewAttemptId: 'attempt-pg-k3-2' });
  assert.equal(reviewAttemptGet(c, 'attempt-pg-k3')?.supersededByAttemptId, 'attempt-pg-k3-2');
  assert.equal(reviewAttemptGet(c, 'attempt-pg-k3-2')?.state, 'FROZEN');
  const oldRevoked = elig.filter((row) => row.reviewAttemptId === 'attempt-pg-k3' && row.state === 'REVOKED');
  const oldEligibleLeft = elig.filter((row) => row.reviewAttemptId === 'attempt-pg-k3' && row.state === 'ELIGIBLE');
  const frozen = elig.find((row) => row.reviewAttemptId === 'attempt-pg-k3-2' && row.state === 'ELIGIBLE');
  assert.deepEqual(oldRevoked.map((row) => row.revision).sort((a, b) => a - b), [1, 3]);
  assert.equal(oldEligibleLeft.length, 0, '旧 attempt 资格按真实物化范围全部失效，不遗漏');
  assert.ok(frozen !== undefined);
  // 旧资格按真实物化范围失效（1/3，不是 QC 流水 4）；新授新版 5；同时间按真实 attempt 区分。
  assert.equal(frozen?.revision, 5);
  assert.ok(oldRevoked.every((row) => row.supersededByAttempt === 'attempt-pg-k3-2'));
  assert.equal(frozen?.supersededByAttempt, null);
  assert.equal(oldRevoked[0]?.createdAt, frozen?.createdAt);
  assert.equal(elig.some((row) => row.revision === 4), false);
  assert.equal(collaborationRevisionFindQcVerdict(c, {
    tenantId, projectId, artifactId, reviewAttemptId: 'attempt-pg-k3', targetRevision: mat.revision, targetSha256: SHA('2'),
  }), undefined);

  const restarted = createProductionRevisionService({ store, now: () => NOW, uuid: () => `k3-pg-r-${++seq}` });
  const reloadedNext = restarted.getPlan(next.planId);
  assert.equal(reloadedNext.reviewAttemptId, 'attempt-pg-k3-2');
  assert.equal(reloadedNext.state, 'FROZEN');
  assert.throws(() => restarted.submitDraft('plan-pg-k3', {
    ...lead, idempotencyKey: 'draft-old', relativePath: 'workspace/run-pg-k3/revisions/9/draft.xlsx', sha256: SHA('1'), sizeBytes: 11, mediaType: xlsx,
  }), (error: unknown) => error instanceof PlatformError && error.code === 'FENCE_STALE_WRITE_REJECTED');
  const nextDraft = restarted.submitDraft(next.planId, {
    ...lead, idempotencyKey: 'draft-k3-next', relativePath: 'workspace/run-pg-k3/revisions/5/draft.xlsx', sha256: SHA('9'), sizeBytes: 13, mediaType: xlsx,
  });
  assert.equal(nextDraft.revision, 5);
  assert.equal(nextDraft.receipt.reviewAttemptId, 'attempt-pg-k3-2');
});
import { collaborationRevisionFindQcVerdict } from '../src/pg/store/collaboration-revisions.js';
