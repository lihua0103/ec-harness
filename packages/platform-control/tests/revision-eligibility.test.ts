/** K6：生产仓储端口（createPgRevisionRepository + 生产服务）贯穿 draft/integrate/materialize(R≥3)/QC/取代/接管，
 *  校验资格与真实物化版同事务落行、继承有效授权快照、严禁取 QC 流水、接管/取代按真实物化范围失效。非 PG 内存假连接。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { ReceiptScope } from '../src/delivery/final-receipt.js';
import { InMemoryDeliveryFinalReceiptStore } from '../src/delivery/final-receipt-store.js';
import { createProductionRevisionService, type RevisionProductionStore } from '../src/collaboration/revision-production.js';
import type { RevisionPlanInput, TrustedRoleClaim } from '../src/collaboration/revision-service.js';
import { deliveryEligibilityGet, deliveryEligibilityListForAttempt } from '../src/pg/store/collaboration-revisions.js';

const NOW = '2026-12-22T00:00:00.000Z';
const SHA = (c: string) => c.repeat(64);
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SCOPE: ReceiptScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: '1.0.0' };
const lead: TrustedRoleClaim = { actorId: 'lead-1', roleId: 'dm-lead', trustedSource: 'server' };
const integrator: TrustedRoleClaim = { actorId: 'int-1', roleId: 'dm-integrator', trustedSource: 'server' };
const qc: TrustedRoleClaim = { actorId: 'qc-1', roleId: 'dm-qc', trustedSource: 'server' };
const contributor: TrustedRoleClaim = { actorId: 'dm-1', roleId: 'dm-dm', trustedSource: 'server' };

const ATTEMPT_COLS = ['attempt_id', 'plan_id', 'tenant_id', 'project_id', 'artifact_id', 'formation_id', 'idempotency_key', 'state', 'staging_dir', 'reservation_key', 'fence_token', 'fence_epoch', 'superseded_by_attempt_id', 'close_reason', 'created_at', 'closed_at'];
const REV_COLS = ['plan_id', 'tenant_id', 'project_id', 'artifact_id', 'revision', 'idempotency_key', 'receipt_id', 'receipt_type', 'stage', 'attempt_id', 'artifact_path', 'artifact_sha256', 'parent_receipt_id', 'fence_token', 'payload', 'created_at'];

/** 最小内存 SQL 假连接：仅覆盖生产仓库/分配器使用的查询形状（非 PG）。 */
function fakeDatabase(eligRows: Array<Record<string, unknown>>) {
  const attempts: Array<Record<string, unknown>> = [];
  const revisions: Array<Record<string, unknown>> = [];
  const changes = (n: number) => ({ changes: n, rowCount: n });
  const parseInsert = (sql: string, params: readonly unknown[]): Record<string, unknown> => {
    const cols = /\(([^)]+)\)/.exec(sql)?.[1].split(',').map((s) => s.trim()) ?? [];
    return Object.fromEntries(cols.map((col, i) => [col, params[i]]));
  };
  const latestForPlan = (planId: unknown) => [...revisions].filter((r) => r.plan_id === planId)
    .sort((a, b) => Number(b.revision) - Number(a.revision) || String(b.created_at).localeCompare(String(a.created_at)))[0];
  return {
    exec() {},
    transaction<T>(fn: () => T): T { return fn(); },
    prepare(sqlRaw: string) {
      const sql = sqlRaw.replace(/\s+/g, ' ');
      return {
        get(...p: unknown[]) {
          if (sql.includes('pg_advisory_xact_lock')) return { locked: 1 };
          if (sql.includes('FROM review_attempts WHERE idempotency_key=?')) return attempts.find((a) => a.idempotency_key === p[0]);
          if (sql.includes('FROM review_attempts WHERE plan_id=?')) return [...attempts].filter((a) => a.plan_id === p[0])
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.attempt_id).localeCompare(String(a.attempt_id)))[0];
          if (sql.includes('FROM review_attempts WHERE attempt_id=?')) return attempts.find((a) => a.attempt_id === p[0]);
          if (sql.includes('FROM review_attempts WHERE tenant_id=? AND project_id=? AND artifact_id=? ORDER BY fence_epoch DESC')) {
            return [...attempts].filter((a) => a.tenant_id === p[0] && a.project_id === p[1] && a.artifact_id === p[2])
              .sort((a, b) => Number(b.fence_epoch) - Number(a.fence_epoch))[0];
          }
          if (sql.includes('MAX(fence_epoch)')) {
            const rows = attempts.filter((a) => a.tenant_id === p[0] && a.project_id === p[1] && a.artifact_id === p[2]);
            return { max_epoch: rows.reduce((m, r) => Math.max(m, Number(r.fence_epoch)), 0) };
          }
          if (sql.includes('FROM collaboration_revisions WHERE idempotency_key=?')) return revisions.find((r) => r.idempotency_key === p[0]);
          if (sql.includes('FROM collaboration_revisions WHERE receipt_id=?')) return revisions.find((r) => r.receipt_id === p[0]);
          if (sql.includes('FROM collaboration_revisions WHERE plan_id=? ORDER BY revision DESC')) return latestForPlan(p[0]);
          if (sql.includes('MAX(revision)')) {
            const rows = revisions.filter((r) => r.tenant_id === p[0] && r.project_id === p[1] && r.artifact_id === p[2]);
            return { max_revision: rows.length === 0 ? null : rows.reduce((m, r) => Math.max(m, Number(r.revision)), 0) };
          }
          if (sql.includes('FROM delivery_eligibility WHERE tenant_id=? AND project_id=? AND artifact_id=? AND revision=? AND review_attempt_id=?')) {
            return eligRows.find((r) => r.tenant_id === p[0] && r.project_id === p[1] && r.artifact_id === p[2]
              && Number(r.revision) === Number(p[3]) && r.review_attempt_id === p[4]);
          }
          if (sql.includes('FROM delivery_eligibility WHERE tenant_id=? AND project_id=? AND artifact_id=? AND review_attempt_id=?')) {
            return eligRows.filter((r) => r.tenant_id === p[0] && r.project_id === p[1] && r.artifact_id === p[2] && r.review_attempt_id === p[3]);
          }
          return undefined;
        },
        all(...p: unknown[]) {
          if (sql.includes('FROM review_attempts WHERE superseded_by_attempt_id=?')) {
            return attempts.filter((a) => a.superseded_by_attempt_id === p[0]);
          }
          if (sql.includes('FROM review_attempts WHERE artifact_id=?')) {
            return attempts.filter((a) => a.artifact_id === p[0]);
          }
          if (sql.includes('FROM collaboration_revisions WHERE attempt_id=?')) {
            return revisions.filter((r) => r.attempt_id === p[0]);
          }
          if (sql.includes('FROM delivery_eligibility WHERE tenant_id=? AND project_id=? AND artifact_id=? AND review_attempt_id=?')) {
            return eligRows.filter((r) => r.tenant_id === p[0] && r.project_id === p[1] && r.artifact_id === p[2] && r.review_attempt_id === p[3]);
          }
          return [];
        },
        run(...p: unknown[]) {
          if (sql.startsWith('INSERT INTO review_attempts')) { attempts.push(parseInsert(sql, p)); return changes(1); }
          if (sql.startsWith('INSERT INTO collaboration_revisions')) {
            const row = parseInsert(sql, p);
            const pk = revisions.find((r) => r.tenant_id === row.tenant_id && r.project_id === row.project_id
              && r.artifact_id === row.artifact_id && Number(r.revision) === Number(row.revision));
            if (pk) throw Object.assign(new Error('collaboration_revisions_pkey'), { code: '23505' });
            const idem = revisions.find((r) => r.idempotency_key === row.idempotency_key);
            if (idem) throw Object.assign(new Error('collaboration_revisions_idempotency_uq'), { code: '23505' });
            revisions.push(row);
            return changes(1);
          }
          if (sql.startsWith('UPDATE review_attempts SET state=?')) {
            const row = attempts.find((a) => a.attempt_id === p[1] && (a.superseded_by_attempt_id === null || a.superseded_by_attempt_id === undefined));
            if (!row) return changes(0);
            row.state = p[0];
            return changes(1);
          }
          if (sql.startsWith('UPDATE review_attempts SET superseded_by_attempt_id=?')) {
            const row = attempts.find((a) => a.attempt_id === p[4] && (a.superseded_by_attempt_id === null || a.superseded_by_attempt_id === undefined));
            if (!row) return changes(0);
            row.superseded_by_attempt_id = p[0];
            row.close_reason = p[1];
            row.closed_at = p[2];
            if (p[3] !== null && p[3] !== undefined) row.state = p[3];
            return changes(1);
          }
          if (sql.startsWith('UPDATE collaboration_revisions SET payload=?')) {
            const row = revisions.find((r) => r.receipt_id === p[1] && r.plan_id === p[2] && r.attempt_id === p[3] && r.fence_token === p[4]);
            if (!row) return changes(0);
            row.payload = p[0];
            return changes(1);
          }
          if (sql.startsWith("UPDATE delivery_eligibility SET state='REVOKED'")) {
            const [superseded, rechecked, tenant, project, artifact, attempt, ...revs] = p as unknown[];
            let n = 0;
            for (const row of eligRows) {
              if (row.tenant_id !== tenant || row.project_id !== project || row.artifact_id !== artifact
                || row.review_attempt_id !== attempt || row.state !== 'ELIGIBLE') continue;
              if (sql.includes('revision IN') && !revs.map(Number).includes(Number(row.revision))) continue;
              row.state = 'REVOKED';
              row.superseded_by_attempt = superseded;
              row.rechecked_at = rechecked;
              n += 1;
            }
            return changes(n);
          }
          return changes(0);
        },
      };
    },
  };
}

function harness() {
  const eligRows: Array<Record<string, unknown>> = [];
  const db = fakeDatabase(eligRows);
  const receipts = new InMemoryDeliveryFinalReceiptStore();
  const store: RevisionProductionStore = {
    db: db as never,
    transaction: <T>(fn: () => T): T => fn(),
    audit() {},
    deliveryRevisionAllocateMax: (identity) => receipts.deliveryRevisionAllocateMax(identity),
    deliveryFinalReceiptIssue: (input) => receipts.deliveryFinalReceiptIssue(input),
    deliveryFinalReceiptGet: (receiptId) => receipts.deliveryFinalReceiptGet(receiptId),
    deliveryFinalReceiptGetByIdempotencyKey: (key) => receipts.deliveryFinalReceiptGetByIdempotencyKey(key),
    deliveryFinalReceiptLatestByArtifact: (identity) => receipts.deliveryFinalReceiptLatestByArtifact(identity),
    deliveryFinalReceiptTransition: (receiptId, change) => receipts.deliveryFinalReceiptTransition(receiptId, change),
    deliveryEligibilityAppend: (row) => {
      const exists = eligRows.some((r) => r.tenant_id === row.tenantId && r.project_id === row.projectId
        && r.artifact_id === row.artifactId && Number(r.revision) === row.revision && r.review_attempt_id === row.reviewAttemptId);
      if (exists) return { appended: false };
      eligRows.push({
        eligibility_id: row.eligibilityId, tenant_id: row.tenantId, project_id: row.projectId, artifact_id: row.artifactId,
        revision: row.revision, review_attempt_id: row.reviewAttemptId, state: row.state, frozen_at: row.frozenAt,
        snapshot_digest: row.snapshotDigest, rechecked_at: row.recheckedAt, valid_until: row.validUntil,
        superseded_by_attempt: row.supersededByAttempt, created_at: row.createdAt,
      });
      return { appended: true };
    },
    deliveryOutboxAppend: (row) => receipts.deliveryOutboxAppend(row),
  };
  let seq = 0;
  const service = createProductionRevisionService({
    store, now: () => NOW, uuid: () => `k6-${++seq}`,
  });
  return { db, eligRows, store, service };
}

const planInput = (overrides: Partial<RevisionPlanInput> = {}): RevisionPlanInput => ({
  scope: SCOPE, tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1',
  formationId: 'formation-1', reviewAttemptId: 'attempt-1', producerRunId: 'run-1', modelId: 'model-1',
  roles: { leadRoleId: 'dm-lead', integratorRoleId: 'dm-integrator', qcRoleId: 'dm-qc', contributorRoleIds: ['dm-dm'], projectOwnerRoleId: 'owner' },
  snapshotDigest: SHA('b'), digests: { guidance: SHA('c'), knowledgeManifest: SHA('d'), input: SHA('e') },
  ...overrides,
});

test('K6 生产仓储端口：draft→integrate→materialize R=3 落资格；QC 流水不代制品；取代/接管按真实物化范围失效且冲突拒绝', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-k6' }));
  const draft = h.service.submitDraft('plan-k6', {
    ...lead, idempotencyKey: 'draft-1', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA('a'), sizeBytes: 10, mediaType: XLSX,
  });
  const c1 = h.service.addContribution('plan-k6', {
    ...contributor, idempotencyKey: 'c-1', artifactRevision: draft.revision, artifactSha256: SHA('a'), reasonCode: 'r', comment: 'c',
  });
  h.service.submitIntegration('plan-k6', {
    ...integrator, idempotencyKey: 'int-1', artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  const mat = h.service.materialize('plan-k6', {
    ...lead, idempotencyKey: 'mat-1', artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.equal(mat.revision, 3, 'R≥3 物化版');
  const identity = { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' };
  const matElig = deliveryEligibilityGet(h.db as never, { ...identity, revision: 3, reviewAttemptId: 'attempt-1' });
  assert.ok(matElig !== undefined, '真实物化版 R=3 必须有确切资格行');
  assert.equal(matElig?.state, 'ELIGIBLE');
  assert.equal(matElig?.snapshotDigest, SHA('b'), '继承冻结授权快照，不自授');
  assert.equal(matElig?.eligibilityId.includes(':3:materialized'), true);
  // 负例：QC 流水版本 4 无资格行，不能拿 QC 流水代制品资格。
  h.service.openQc('plan-k6', { ...qc, targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId });
  h.service.decideQc('plan-k6', { ...qc, idempotencyKey: 'qc-1', decision: 'approve', reasonCode: 'ok' });
  assert.equal(deliveryEligibilityGet(h.db as never, { ...identity, revision: 4, reviewAttemptId: 'attempt-1' }), undefined);
  assert.equal(deliveryEligibilityGet(h.db as never, { ...identity, revision: 3, reviewAttemptId: 'attempt-1' })?.state, 'ELIGIBLE');

  // 新整合取代旧物化：旧 R=3 失效，新物化 R=6 有效。
  void draft;
  h.service.submitIntegration('plan-k6', {
    ...integrator, idempotencyKey: 'int-2', artifact: { sha256: SHA('2'), sizeBytes: 14, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [],
  });
  assert.equal(deliveryEligibilityGet(h.db as never, { ...identity, revision: 3, reviewAttemptId: 'attempt-1' })?.state, 'REVOKED');
  const mat2 = h.service.materialize('plan-k6', {
    ...lead, idempotencyKey: 'mat-2', artifact: { sha256: SHA('2'), sizeBytes: 14, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.equal(mat2.revision, 6);
  assert.equal(deliveryEligibilityGet(h.db as never, { ...identity, revision: 6, reviewAttemptId: 'attempt-1' })?.state, 'ELIGIBLE');
  assert.equal(deliveryEligibilityGet(h.db as never, { ...identity, revision: 3, reviewAttemptId: 'attempt-1' })?.state, 'REVOKED');

  // 接管：旧 attempt 全部资格（1/3/6）失效不遗漏；新 attempt 授真实新版本 7；不造 QC 流水行。
  const next = h.service.takeover('plan-k6', { actorId: 'owner-1', reasonCode: 'takeover', newReviewAttemptId: 'attempt-2' });
  const oldRows = deliveryEligibilityListForAttempt(h.db as never, { ...identity, reviewAttemptId: 'attempt-1' });
  assert.deepEqual(oldRows.map((r) => r.revision).sort((a, b) => a - b), [1, 3, 6]);
  assert.ok(oldRows.every((r) => r.state === 'REVOKED'));
  for (const row of oldRows.filter((r) => r.revision !== 3)) {
    assert.equal(row.supersededByAttempt, 'attempt-2');
  }
  assert.equal(oldRows.find((r) => r.revision === 3)?.supersededByAttempt, 'attempt-1', '已因取代失效的旧版保留原失效留痕');
  const newRows = deliveryEligibilityListForAttempt(h.db as never, { ...identity, reviewAttemptId: 'attempt-2' });
  assert.equal(newRows.length, 1);
  assert.equal(newRows[0].revision, 7);
  assert.equal(newRows[0].state, 'ELIGIBLE');
  assert.equal(h.service.getPlan(next.planId).reviewAttemptId, 'attempt-2');

  // 冲突拒绝：同键同版本资格已存在但结论快照不同 → FINAL_RECEIPT_CONFLICT，不覆盖不静默。
  const h2 = harness();
  h2.service.createPlan(planInput({ planId: 'plan-conflict' }));
  const d2 = h2.service.submitDraft('plan-conflict', {
    ...lead, idempotencyKey: 'draft-c', relativePath: 'workspace/run-1/revisions/1/draft.xlsx', sha256: SHA('a'), sizeBytes: 10, mediaType: XLSX,
  });
  const cc = h2.service.addContribution('plan-conflict', {
    ...contributor, idempotencyKey: 'c-c', artifactRevision: d2.revision, artifactSha256: SHA('a'), reasonCode: 'r', comment: 'c',
  });
  h2.service.submitIntegration('plan-conflict', {
    ...integrator, idempotencyKey: 'int-c', artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: cc.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  h2.eligRows.push({
    eligibility_id: 'preexisting-conflict', tenant_id: 'tenant-1', project_id: 'proj-1', artifact_id: 'artifact-1',
    revision: 3, review_attempt_id: 'attempt-1', state: 'INELIGIBLE', frozen_at: NOW,
    snapshot_digest: SHA('f'), rechecked_at: null, valid_until: null, superseded_by_attempt: null, created_at: NOW,
  });
  assert.throws(() => h2.service.materialize('plan-conflict', {
    ...lead, idempotencyKey: 'mat-c', artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  }), isCode('FINAL_RECEIPT_CONFLICT'));
});
