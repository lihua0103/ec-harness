/** AP6 非 PG 定点：真实协作状态机（InMemoryRevisionService）物化 → 独立 QC 明确批准 → 独立 grant →
 *  AP 签发（审定版 R 与存储回执序号解耦）→ 消费复验；覆盖退回覆盖旧批、升级、跨租户、已占号、
 *  缺 revision、复核歧义资格与同时间新旧资格并列（关联未替代 attempt + 确切 revision）。
 *  合成数据，无真实业务数据；不连 PG。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { installFinalReceiptPgMock, createMockPgPlatformStore } from './final-receipt-pg-fixture.js';
import { receiptStoreSelect, receiptStoreCommand, seedRevisionAllocations } from './final-receipt-memory-sql.js';
import type { RevisionProductionStore } from '../src/collaboration/revision-production.js';
import type {
  RevisionPersistenceEvent,
  RevisionPlanInput,
  RevisionPlanRepository,
  ReviewAttemptRecord,
  TrustedRoleClaim,
} from '../src/collaboration/revision-service.js';
import type { FinalReceiptIssueRequest } from '../src/delivery/final-receipt-service.js';

// EL03B5：生产签发入口只认真实 PgPlatformStore 绑定的受控写入器（同连接事务围栏）。
// 受控连接桩必须先于任何 src 模块加载注册，故 src 模块一律在此之后动态导入。
await installFinalReceiptPgMock();
const { PlatformError } = await import('../src/registry.js');
const { InMemoryRevisionAllocator } = await import('../src/delivery/revision-allocator.js');
const {
  createProductionRevisionService,
  deserializeRevisionPlan,
  serializeRevisionPlan,
} = await import('../src/collaboration/revision-production.js');
const {
  createFinalReceiptProductionSystem,
  currentSnapshotDigestOf,
  qcSealOf,
} = await import('../src/delivery/final-receipt-production.js');
const { createConsumerGrantService } = await import('../src/delivery/consumer-grant-service.js');
const { resolveCurrentEligibilityRow } = await import('../src/delivery/consumer-grant-store.js');

const ORG = 'ORG1';
const PROJECT = 'P1';
const ARTIFACT = 'art-1';
const ATTEMPT = 'attempt-1';
const FORMATION = 'formation-1';
const RUN = 'run-1';
const CONSUMER_RUN = 'run-c1';
const NOW = '2026-12-22T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const SNAPSHOT = 'b'.repeat(64);
const SHA_DRAFT = 'a'.repeat(64);
const SHA1 = '1'.repeat(64);
const SHA2 = '2'.repeat(64);
const SHA3 = '3'.repeat(64);
const DIGESTS = { guidance: 'c'.repeat(64), knowledgeManifest: 'd'.repeat(64), input: 'e'.repeat(64) };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PRINCIPAL = { actorId: 'operator1', kind: 'operator' as const, orgId: ORG, region: 'CN' };
const OTHER_TENANT = { actorId: 'operator2', kind: 'operator' as const, orgId: 'ORG2', region: 'CN' };

const lead: TrustedRoleClaim = { actorId: 'lead-1', roleId: 'dm-lead', trustedSource: 'server' };
const integrator: TrustedRoleClaim = { actorId: 'integrator-1', roleId: 'dm-integrator', trustedSource: 'server' };
const qc: TrustedRoleClaim = { actorId: 'qc-1', roleId: 'dm-qc', trustedSource: 'server' };
const contributor: TrustedRoleClaim = { actorId: 'dm-1', roleId: 'dm-dm', trustedSource: 'server' };

const planInput = (planId: string): RevisionPlanInput => ({
  planId, scope: { orgId: ORG, regionId: 'CN', projectId: PROJECT, sceneId: 'S1', formationVersion: '1' },
  tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT, formationId: FORMATION, reviewAttemptId: ATTEMPT,
  producerRunId: RUN, modelId: 'm-1',
  roles: { leadRoleId: 'dm-lead', integratorRoleId: 'dm-integrator', qcRoleId: 'dm-qc', contributorRoleIds: ['dm-dm'], projectOwnerRoleId: 'project-owner' },
  snapshotDigest: SNAPSHOT, digests: DIGESTS,
});

type EventRow = { event: RevisionPersistenceEvent; snapshot: string };

function createFlow(planId: string) {
  const events: EventRow[] = [];
  const snapshots = new Map<string, string>();
  const attempts: ReviewAttemptRecord[] = [];
  let seq = 0;
  const repository: RevisionPlanRepository = {
    createAttempt(plan) {
      attempts.push({
        attemptId: plan.reviewAttemptId, planId: plan.planId, formationId: plan.formationId, state: plan.state,
        stagingDir: plan.stagingDir, reservationKey: plan.reservationKey, createdAt: plan.createdAt,
        supersededByAttemptId: null, closedAt: null, closeReason: null,
      });
    },
    load: (id) => {
      const payload = snapshots.get(id);
      return payload === undefined ? undefined : deserializeRevisionPlan(payload) ?? undefined;
    },
    save(plan, event) {
      const snapshot = serializeRevisionPlan(plan);
      snapshots.set(plan.planId, snapshot);
      if (event) events.push({ event, snapshot });
    },
    listAttempts: () => attempts.map((item) => ({ ...item })),
  };
  const allocator = new InMemoryRevisionAllocator({ now: () => NOW });
  const service = createProductionRevisionService({
    store: { db: {}, transaction: <T>(fn: () => T): T => fn() } as unknown as RevisionProductionStore,
    now: () => NOW, uuid: () => `uuid-${++seq}`, repository, allocator,
  });
  service.createPlan(planInput(planId));
  const draft = service.submitDraft(planId, {
    ...lead, idempotencyKey: 'draft-1', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  });
  const c1 = service.addContribution(planId, {
    ...contributor, idempotencyKey: 'c-1', artifactRevision: draft.revision, artifactSha256: SHA_DRAFT,
    reasonCode: 'clarity', comment: '补充口径',
  });
  const integrate = (key: string, sha: string, fileName: string) => service.submitIntegration(planId, {
    ...integrator, idempotencyKey: key,
    artifact: { sha256: sha, sizeBytes: 12, mediaType: XLSX, fileName },
    decisions: key === 'int-1' ? [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }] : [],
  });
  const materialize = (key: string, sha: string, fileName: string) => service.materialize(planId, {
    ...lead, idempotencyKey: key,
    artifact: { sha256: sha, sizeBytes: 12, mediaType: XLSX, fileName },
  });
  const qcRound = (key: string, mat: ReturnType<typeof materialize>, decision: 'approve' | 'request_revision') => {
    service.openQc(planId, {
      ...qc, targetRevision: mat.revision, targetSha256: mat.receipt.artifact.sha256, targetReceiptId: mat.receipt.receiptId,
    });
    return service.decideQc(planId, { ...qc, idempotencyKey: key, decision, reasonCode: 'ok', summary: 'qc' });
  };
  const approvedFlow = () => {
    integrate('int-1', SHA1, 'final.json');
    const mat = materialize('mat-1', SHA1, 'final.json');
    const decision = qcRound('qc-1', mat, 'approve');
    return { mat, decision };
  };
  return { service, events, attempts, integrate, materialize, qcRound, approvedFlow };
}

interface DbState {
  events: EventRow[];
  attemptRows: Array<Record<string, unknown>>;
  eligibilityRows: Array<Record<string, unknown>> | null;
  grants: Array<Record<string, unknown>>;
  audits: Array<{ actor: string; action: string; target: string; details: unknown }>;
}

const attemptRowOf = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  attempt_id: ATTEMPT, plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT,
  formation_id: FORMATION, idempotency_key: `attempt:${ATTEMPT}`, state: 'APPROVED',
  staging_dir: `workspace/${RUN}/attempts/${ATTEMPT}/staging`, reservation_key: `attempt:${ATTEMPT}`,
  fence_token: 'fence-1', fence_epoch: 1, superseded_by_attempt_id: null, close_reason: null,
  created_at: NOW, closed_at: null, ...patch,
});

const baseDbState = (events: EventRow[], planId = 'plan-1'): DbState => ({
  events,
  attemptRows: [attemptRowOf({ plan_id: planId })],
  eligibilityRows: null,
  grants: [],
  audits: [],
});

const collabRows = (state: DbState): Array<Record<string, unknown>> =>
  state.events.map(({ event, snapshot }) => ({
    plan_id: (JSON.parse(snapshot) as { plan?: { planId?: string } }).plan?.planId ?? 'plan-1',
    tenant_id: event.receipt.identity.tenantId, project_id: event.receipt.identity.projectId,
    artifact_id: event.receipt.identity.artifactId, revision: event.receipt.identity.revision,
    idempotency_key: event.idempotencyKey, receipt_id: event.receipt.receiptId, receipt_type: event.receiptType,
    stage: event.stage, attempt_id: event.receipt.reviewAttemptId, artifact_path: event.relativePath,
    artifact_sha256: event.sha256, parent_receipt_id: event.parentReceiptId, fence_token: event.receipt.fenceToken,
    payload: snapshot, created_at: event.createdAt,
  }));

const eligibilityRowsOf = (state: DbState): Array<Record<string, unknown>> => {
  if (state.eligibilityRows !== null) return state.eligibilityRows;
  return state.events.map(({ event }) => ({
    eligibility_id: `elg-${event.receipt.receiptId}`, tenant_id: event.receipt.identity.tenantId,
    project_id: event.receipt.identity.projectId, artifact_id: event.receipt.identity.artifactId,
    revision: event.receipt.identity.revision, review_attempt_id: event.receipt.reviewAttemptId,
    state: event.receipt.eligibility.state, frozen_at: event.receipt.eligibility.frozenAt,
    snapshot_digest: perSnapshotOf(event), valid_until: null, created_at: event.createdAt,
  }));
};
const perSnapshotOf = (_event: RevisionPersistenceEvent): string => SNAPSHOT;

const GRANT_COLUMNS = [
  'grant_id', 'tenant_id', 'project_id', 'artifact_id', 'revision', 'artifact_sha256', 'consumer_run_id', 'purpose',
  'state', 'idempotency_key', 'authorized_by', 'authorized_at', 'expires_at', 'revoked_by', 'revoked_at', 'revoke_reason',
  'created_at', 'updated_at',
];

function makeDb(state: DbState) {
  const rowsOf = (sql: string, params: readonly unknown[]): Record<string, unknown>[] => {
    const storeRows = receiptStoreSelect(sql, params, state);
    if (storeRows !== undefined) return storeRows;
    if (sql.includes('INSERT INTO delivery_consumer_grants')) return [];
    if (sql.includes('FROM delivery_consumer_grants')) {
      if (sql.includes('WHERE grant_id=?')) return state.grants.filter((row) => row.grant_id === params[0]);
      if (sql.includes('WHERE tenant_id=? AND idempotency_key=?')) {
        return state.grants.filter((row) => row.tenant_id === params[0] && row.idempotency_key === params[1]);
      }
      if (sql.includes('AND revision=?')) {
        const [tenantId, projectId, artifactId, revision, sha, consumerRunId, purpose] = params;
        return state.grants.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
          && row.artifact_id === artifactId && Number(row.revision) === Number(revision)
          && row.artifact_sha256 === sha && row.consumer_run_id === consumerRunId
          && row.purpose === purpose && row.state === 'ACTIVE');
      }
      const [tenantId, projectId, consumerRunId, purpose] = params;
      return state.grants.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.consumer_run_id === consumerRunId && row.purpose === purpose && row.state === 'ACTIVE');
    }
    if (sql.includes('FROM projects WHERE project_id=?')) return params[0] === PROJECT ? [{ project_id: PROJECT }] : [];
    if (sql.includes('FROM runs WHERE run_id=?')) {
      const runId = String(params[0]);
      if (runId !== RUN && runId !== CONSUMER_RUN) return [];
      const workId = runId === RUN ? 'work-1' : 'work-c1';
      const body = {
        runId, workId, knowledge: { snapshotDigest: SNAPSHOT, projectId: PROJECT, orgId: ORG, region: 'CN', scenario: 'S1' },
        snapshot: { runId, state: 'SUCCEEDED' },
      };
      return [{ body: JSON.stringify(body) }];
    }
    if (sql.includes('FROM works WHERE work_id=?')) {
      const workId = String(params[0]);
      if (workId !== 'work-1' && workId !== 'work-c1') return [];
      return [{ body: JSON.stringify({ workId, projectId: PROJECT }) }];
    }
    if (sql.includes('FROM review_attempts WHERE tenant_id=?')) {
      const [tenantId, projectId, artifactId] = params;
      return state.attemptRows
        .filter((row) => row.tenant_id === tenantId && row.project_id === projectId
          && row.artifact_id === artifactId && row.superseded_by_attempt_id === null)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
          || String(b.attempt_id).localeCompare(String(a.attempt_id)))
        .slice(0, 2);
    }
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) {
      let rows = state.attemptRows.filter((row) => row.attempt_id === params[0]);
      if (sql.includes('AND tenant_id=?')) {
        const [attemptId, tenantId, projectId, artifactId] = params;
        rows = rows.filter((row) => row.attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId);
      }
      return rows;
    }
    if (sql.includes('FROM formation_step_attempts WHERE run_id=?')) {
      return params[0] === RUN ? [{ formation_id: FORMATION, step_id: 'lead' }] : [];
    }
    if (sql.includes('FROM formations WHERE formation_id=?')) {
      return params[0] === FORMATION
        ? [{ work_id: 'work-1', scenario_id: 'S1', plan_version: 1, state: 'DONE' }]
        : [];
    }
    if (sql.includes('FROM formation_steps WHERE formation_id=?')) {
      return params[0] === FORMATION ? [{ role_id: 'dm-lead' }] : [];
    }
    if (sql.includes('FROM tenant_directory WHERE tenant_id=?')) return params[0] === ORG ? [{ region: 'CN' }] : [];
    if (sql.includes('SELECT revision, state, snapshot_digest, valid_until, created_at FROM delivery_eligibility')) {
      const [attemptId, tenantId, projectId, artifactId, revision] = params;
      return eligibilityRowsOf(state)
        .filter((row) => row.review_attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId
          && (revision === undefined || Number(row.revision) === Number(revision)))
        .sort((a, b) => Number(b.revision) - Number(a.revision)
          || String(b.created_at).localeCompare(String(a.created_at)));
    }
    if (sql.includes('FROM collaboration_revisions') && sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) {
      const [attemptId, tenantId, projectId, artifactId] = params;
      return collabRows(state)
        .filter((row) => row.attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId)
        .sort((a, b) => Number(b.revision) - Number(a.revision)
          || String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 1);
    }
    if (sql.includes('SELECT revision, artifact_sha256, receipt_id FROM collaboration_revisions')) {
      const [tenantId, projectId, artifactId, attemptId, sha] = params;
      return collabRows(state)
        .filter((row) => row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
          && row.attempt_id === attemptId && row.artifact_sha256 === sha
          && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
        .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1);
    }
    if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) {
      const [attemptId, sha, tenantId, projectId, artifactId] = params;
      return collabRows(state)
        .filter((row) => row.attempt_id === attemptId && row.artifact_sha256 === sha
          && row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
          && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
        .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1)
        .map((row) => ({ receipt_id: row.receipt_id }));
    }
    if (sql.includes('FROM run_artifacts')) {
      const [runId, relativePath] = params;
      return collabRows(state)
        .filter((row) => runId === RUN && row.artifact_path === relativePath)
        .map((row) => ({ digest: row.artifact_sha256 }));
    }
    if (sql.includes('FROM delivery_revision_allocations')) {
      return [{ maxrev: state.events.length }];
    }
    if (sql.includes('FROM delivery_final_receipts')) return [];
    return [];
  };
  const getRow = (sql: string, params: readonly unknown[]): Record<string, unknown> | undefined => {
    if (sql.includes('INSERT INTO audit_events')) {
      const [actor, action, target, details, createdAt, correlationId] = params;
      state.audits.push({ actor: String(actor), action: String(action), target: String(target), details: { raw: String(details), createdAt, correlationId } });
      return undefined;
    }
    if (sql.includes('INSERT INTO delivery_consumer_grants')) {
      const row: Record<string, unknown> = {};
      GRANT_COLUMNS.forEach((column, index) => { row[column] = params[index]; });
      if (state.grants.some((item) => item.tenant_id === row.tenant_id && item.idempotency_key === row.idempotency_key)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      state.grants.push(row);
      return undefined;
    }
    if (sql.includes('UPDATE delivery_consumer_grants')) {
      const [revokedBy, revokedAt, reason, updatedAt, grantId] = params;
      const row = state.grants.find((item) => item.grant_id === grantId && item.state === 'ACTIVE');
      if (row !== undefined) Object.assign(row, { state: 'REVOKED', revoked_by: revokedBy, revoked_at: revokedAt, revoke_reason: reason, updated_at: updatedAt });
      return undefined;
    }
    return rowsOf(sql, params)[0];
  };
  const runRow = (sql: string, params: readonly unknown[]): unknown => {
    const cmd = receiptStoreCommand(sql, params, state);
    if (cmd !== undefined) return cmd;
    return getRow(sql, params);
  };
  let transactionDepth = 0;
  return {
    get transactionDepth() { return transactionDepth; },
    exec(): void {},
    close(): void {},
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => {
          const cmd = receiptStoreCommand(sql, params, state);
          if (cmd !== undefined) return cmd;
          return getRow(sql, params);
        },
        all: (...params: unknown[]) => rowsOf(sql, params),
        run: (...params: unknown[]) => {
          const result = runRow(sql, params);
          return result !== undefined && result !== null && typeof result === 'object' && 'changes' in result ? result : { changes: 1, rowCount: 1 };
        },
      };
    },
    transaction<T>(action: () => T): T {
      if (transactionDepth > 0) return action();
      const grantsSnapshot = state.grants.map((row) => ({ ...row }));
      const auditLength = state.audits.length;
      transactionDepth += 1;
      try {
        return action();
      } catch (error) {
        state.grants.splice(0, state.grants.length, ...grantsSnapshot);
        state.audits.length = auditLength;
        throw error;
      } finally {
        transactionDepth -= 1;
      }
    },
  };
}

const issueRequestOf = (path: string, sha: string, consumerRunId = CONSUMER_RUN, authorized = true): FinalReceiptIssueRequest => ({
  scope: { orgId: ORG, regionId: 'CN', projectId: PROJECT, sceneId: 'S1', formationVersion: '1' },
  tenantId: ORG, artifactId: ARTIFACT, producerRunId: RUN, formationId: FORMATION, reviewAttemptId: ATTEMPT,
  declaredTerminalState: 'COMPLETE', receiptType: 'final', submissionId: `sub-${sha.slice(0, 6)}`,
  artifact: { path, sha256: sha, sizeBytes: 12, mediaType: XLSX },
  digests: DIGESTS, eligibility: { frozenAt: NOW, snapshotDigest: SNAPSHOT },
  consumer: { consumerRunId, purpose: 'scoring', authorized },
  producer: { roleId: 'dm-lead', modelId: 'm-1' },
});

const grantInputOf = (revision: number, sha: string, key: string) => ({
  projectId: PROJECT, artifactId: ARTIFACT, revision, artifactSha256: sha,
  consumerRunId: CONSUMER_RUN, purpose: 'scoring', expiresAt: FUTURE, idempotencyKey: key,
});

const throwsPlatform = (code: string, detail?: RegExp) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal(error.code, code, error.message);
  if (detail !== undefined) assert.match(error.message, detail);
  return true;
};

test('AP6 正例：真实协作物化(R=3)→独立QC批准(流水4)→grant→issue(存储序号5/外部R=3)→consume；跨租户/缺revision/歧义拒', async () => {
  const flow = createFlow('plan-1');
  const { mat, decision } = flow.approvedFlow();
  assert.equal(decision.state, 'APPROVED');
  assert.equal(mat.revision, 3);
  assert.equal(flow.events.length, 4); // draft/integrated/revision/qc，已占存储序号 1..4
  const state = baseDbState(flow.events);
  const db = makeDb(state);
  // 已占存储序号 1..4 预置进分配账：签发走真实 PgPlatformStore 受控写入器（EL03B5），序号取 max+1=5。
  seedRevisionAllocations(state, flow.events.map(({ event }) => ({
    tenantId: event.receipt.identity.tenantId, projectId: event.receipt.identity.projectId,
    artifactId: event.receipt.identity.artifactId, revision: event.receipt.identity.revision,
  })));
  const { store, db: connDb } = await createMockPgPlatformStore(db);
  const grants = createConsumerGrantService({ db: connDb as never, authorize: () => undefined, now: () => NOW });
  const { service } = createFinalReceiptProductionSystem({ store: store as never, db: connDb as never, now: () => NOW });

  const granted = grants.grant(PRINCIPAL, grantInputOf(mat.revision, SHA1, 'grant-1'));
  assert.equal(granted.grant.revision, 3);
  assert.equal(granted.grant.artifactSha256, SHA1);
  // 缺 revision 一律拒绝。
  assert.throws(() => grants.grant(PRINCIPAL, { ...grantInputOf(3, SHA1, 'grant-no-rev'), revision: undefined }),
    throwsPlatform('FINAL_RECEIPT_INVALID', /revision/));
  // 跨租户不能借他租户的协作材料授权或签发。
  assert.throws(() => grants.grant(OTHER_TENANT, grantInputOf(mat.revision, SHA1, 'grant-other-tenant')),
    throwsPlatform('FINAL_RECEIPT_INVALID'));
  assert.throws(() => service.issueFinalReceipt({ ...issueRequestOf(mat.relativePath, SHA1), tenantId: 'ORG2' }),
    throwsPlatform('FINAL_RECEIPT_INVALID'));

  const issued = service.issueFinalReceipt(issueRequestOf(mat.relativePath, SHA1));
  assert.equal(issued.revision, 3, '外部/审定 revision=审定制品版本 R');
  assert.equal(issued.receipt.identity.revision, 5, '存储回执序号=已占号 1..4 之后的下一个序列');
  assert.equal(issued.receipt.parentReceiptId, mat.receipt.receiptId);
  const replay = service.issueFinalReceipt(issueRequestOf(mat.relativePath, SHA1));
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, issued.receiptId);
  assert.equal(replay.revision, 3);

  const consumed = service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    expectedRevision: 3, purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAPSHOT,
  });
  assert.equal(consumed.sha256, SHA1);
  assert.equal(consumed.receipt.identity.revision, 5);
  assert.equal(consumed.revision, 3);
  // AP8：外部 verifiedArtifact.revision 为权威 QC 审定版本 R=3，不是回执存储流水 5；
  // 同时核 sha 与确切 parentReceiptId 绑定，错绑/篡改不成立。
  assert.deepEqual(qcSealOf(db as never, consumed.receipt), { artifactId: ARTIFACT, revision: 3, sha256: SHA1 });
  assert.equal(qcSealOf(db as never, { ...consumed.receipt, parentReceiptId: 'other-receipt' }), null);
  assert.equal(qcSealOf(db as never, { ...consumed.receipt, artifact: { ...consumed.receipt.artifact, sha256: SHA2 } }), null);
  // 外部 expectedRevision 用存储序号（5）而非审定版（3）→ 拒。
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    expectedRevision: 5, purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAPSHOT,
  }), throwsPlatform('FINAL_RECEIPT_CONFLICT'));

  // 歧义 attempt（两条未替代）→ 授权/签发拒。
  state.attemptRows.push(attemptRowOf({ attempt_id: 'attempt-2' }));
  assert.throws(() => grants.grant(PRINCIPAL, grantInputOf(mat.revision, SHA1, 'grant-ambiguous')),
    throwsPlatform('FINAL_RECEIPT_INVALID', /review-attempt/));
  state.attemptRows.pop();
});

test('AP6 退回覆盖旧批：旧 R 被最新退回/新批准覆盖后不得再授权/签发/消费；新 R 正常放行', async () => {
  const flow = createFlow('plan-2');
  flow.integrate('int-1', SHA1, 'final.json');
  const mat1 = flow.materialize('mat-1', SHA1, 'final.json');
  const qc1 = flow.qcRound('qc-r1', mat1, 'request_revision');
  assert.equal(qc1.state, 'REVISE');
  const mat2 = flow.materialize('mat-2', SHA2, 'final.json');
  const qc2 = flow.qcRound('qc-a2', mat2, 'approve');
  assert.equal(qc2.state, 'APPROVED');
  assert.ok(mat2.revision > mat1.revision);
  const state = baseDbState(flow.events, 'plan-2');
  const db = makeDb(state);
  seedRevisionAllocations(state, flow.events.map(({ event }) => ({
    tenantId: event.receipt.identity.tenantId, projectId: event.receipt.identity.projectId,
    artifactId: event.receipt.identity.artifactId, revision: event.receipt.identity.revision,
  })));
  const { store, db: connDb } = await createMockPgPlatformStore(db);
  const grants = createConsumerGrantService({ db: connDb as never, authorize: () => undefined, now: () => NOW });
  const { service } = createFinalReceiptProductionSystem({ store: store as never, db: connDb as never, now: () => NOW });

  // 旧批 R1 已被退回/新批准覆盖（最新 qc 行只批准 R2/SHA2）：授权/签发一律拒，旧批准不得复活。
  assert.throws(() => grants.grant(PRINCIPAL, grantInputOf(mat1.revision, SHA1, 'grant-old')),
    throwsPlatform('FINAL_RECEIPT_INVALID', /qc-seal/));
  assert.throws(() => service.issueFinalReceipt(issueRequestOf(mat1.relativePath, SHA1)),
    throwsPlatform('FINAL_RECEIPT_INVALID', /qc/));

  const granted = grants.grant(PRINCIPAL, grantInputOf(mat2.revision, SHA2, 'grant-new'));
  assert.equal(granted.grant.revision, mat2.revision);
  const issued = service.issueFinalReceipt(issueRequestOf(mat2.relativePath, SHA2));
  assert.equal(issued.revision, mat2.revision);
  assert.ok(issued.receipt.identity.revision > mat2.revision, '存储序号与审定版解耦且大于已占号');
  const consumed = service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    expectedRevision: mat2.revision, purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAPSHOT,
  });
  assert.equal(consumed.sha256, SHA2);

  // 已批准并已签发后，新整合/新 QC 退回（最新 qc 行 request_revision）覆盖旧批准：旧批消费即拒。
  flow.service.submitIntegration('plan-2', {
    ...integrator, idempotencyKey: 'int-2',
    artifact: { sha256: SHA3, sizeBytes: 12, mediaType: XLSX, fileName: 'v2.json' }, decisions: [],
  });
  const mat3 = flow.materialize('mat-3', SHA3, 'v2.json');
  const qc3 = flow.qcRound('qc-r3', mat3, 'request_revision');
  assert.equal(qc3.state, 'REVISE');
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    expectedRevision: mat2.revision, purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAPSHOT,
  }), throwsPlatform('FINAL_RECEIPT_INVALID', /qc/));
  assert.throws(() => grants.grant(PRINCIPAL, grantInputOf(mat2.revision, SHA2, 'grant-after-return')),
    throwsPlatform('FINAL_RECEIPT_INVALID', /qc-seal/));
});

test('AP6 升级耗尽拒绝 + 同时间新旧资格并列按未替代 attempt 与确切 revision 消歧', () => {
  const flow = createFlow('plan-3');
  flow.integrate('int-1', SHA1, 'final.json');
  const m1 = flow.materialize('mat-1', SHA1, 'final.json');
  flow.qcRound('qc-r1', m1, 'request_revision');
  const m2 = flow.materialize('mat-2', SHA2, 'final.json');
  flow.qcRound('qc-r2', m2, 'request_revision');
  const m3 = flow.materialize('mat-3', SHA3, 'final.json');
  const escalated = flow.qcRound('qc-r3', m3, 'request_revision');
  assert.equal(escalated.state, 'ESCALATED');
  const db = makeDb(baseDbState(flow.events, 'plan-3'));
  const grants = createConsumerGrantService({ db: db as never, authorize: () => undefined, now: () => NOW });
  assert.throws(() => grants.grant(PRINCIPAL, grantInputOf(m3.revision, SHA3, 'grant-escalated')),
    throwsPlatform('FINAL_RECEIPT_INVALID', /qc-seal/));

  // K4 接管同 input.at：旧 attempt 撤销行与新 attempt 冻结行同 revision、同 created_at。
  const tieState: DbState = {
    events: [],
    attemptRows: [
      attemptRowOf({ attempt_id: 'attempt-1', superseded_by_attempt_id: 'attempt-2', created_at: NOW }),
      attemptRowOf({ attempt_id: 'attempt-2', superseded_by_attempt_id: null, created_at: NOW }),
    ],
    eligibilityRows: [
      {
        eligibility_id: 'elg-old-revoked', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT,
        revision: 4, review_attempt_id: 'attempt-1', state: 'REVOKED', frozen_at: NOW,
        snapshot_digest: 'a'.repeat(64), valid_until: null, created_at: NOW,
      },
      {
        eligibility_id: 'elg-new-frozen', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT,
        revision: 4, review_attempt_id: 'attempt-2', state: 'ELIGIBLE', frozen_at: NOW,
        snapshot_digest: 'f'.repeat(64), valid_until: null, created_at: NOW,
      },
    ],
    grants: [], audits: [],
  };
  const tieDb = makeDb(tieState);
  const identity = { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT };
  // 只认未替代 attempt-2 的 ELIGIBLE 快照，不因同时间旧 REVOKED 行误判/漏撤销。
  assert.equal(currentSnapshotDigestOf(tieDb as never, identity), 'f'.repeat(64));
  assert.equal(resolveCurrentEligibilityRow(tieDb as never, { ...identity, reviewAttemptId: 'attempt-1', revision: 4 }), null);
  assert.equal(resolveCurrentEligibilityRow(tieDb as never, { ...identity, reviewAttemptId: 'attempt-2', revision: 4 })?.state, 'ELIGIBLE');
  // 两条未替代 attempt 歧义 → 拒（不猜）。
  tieState.attemptRows.push(attemptRowOf({ attempt_id: 'attempt-3', superseded_by_attempt_id: null, created_at: NOW }));
  assert.throws(() => currentSnapshotDigestOf(tieDb as never, identity),
    throwsPlatform('FINAL_RECEIPT_INVALID', /review-attempt/));
});
