/** EL-03 AP4 真实 PG 正向流程 + 审计失败回滚反例（只写不跑：隔离 PG 不可用整段 skip）。
 *  正向：协作已物化 revision+sha + 独立同版 ACTIVE QC（K2 形状）→ 独立 grant → AP 签发终稿
 *        → 按请求消费者消费（精确绑定审定版本，不 max+1）→ 撤回 → 消费拒绝；审计同事务落 audit_events。
 *  反例：audit_events 写入触发器失败 → grant 插入随事务回滚（账本零残留）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import {
  deliveryEligibilityAppend,
  deliveryFinalReceiptGet,
  deliveryFinalReceiptGetByIdempotencyKey,
  deliveryFinalReceiptIssueAtomic,
  deliveryFinalReceiptLatestByArtifact,
  deliveryFinalReceiptTransition,
  deliveryOutboxAppend,
  deliveryRevisionAllocateMax,
} from '../src/pg/store/delivery-final-receipt.js';
import type { DeliveryFinalReceiptStorePort } from '../src/delivery/final-receipt-store.js';
import { createFinalReceiptProductionSystem } from '../src/delivery/final-receipt-production.js';
import { createConsumerGrantService } from '../src/delivery/consumer-grant-service.js';
import { PlatformError } from '../src/registry.js';

const ORG = 'ORG1';
const PROJECT = 'P1';
const ARTIFACT = 'art-1';
const SHA = 'a'.repeat(64);
const SNAP = 'b'.repeat(64);
const DIGEST_G = 'c'.repeat(64);
const DIGEST_K = 'd'.repeat(64);
const DIGEST_I = 'e'.repeat(64);
const NOW = '2026-12-22T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const AUDITED_REVISION = 5;
const RUN = 'run-p1';
const CONSUMER_RUN = 'run-c1';
const ATTEMPT = 'attempt-1';
const FORMATION = 'formation-a';
const WORK = 'work-1';

const SQL_OF = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../pg/migrations/${file}`, import.meta.url)), 'utf8');
const EL03 = SQL_OF('el-03-final-receipt.sql');
const GRANTS = SQL_OF('el-03-consumer-grants.sql');
const EL04 = SQL_OF('el-04-collaboration.sql');

let conn: PgConnection | undefined;
const pg = (t: TestContext): PgConnection => {
  if (conn !== undefined) return conn;
  try {
    const url = openFixtureSchemaUrl(t, 'elfrpg', { schemaFiles: ['control-schema.sql'] });
    const c = new PgConnection(url);
    c.exec(EL04);
    c.exec(EL03);
    c.exec(GRANTS);
    // 存量 control-schema 无编排列：测试内补齐 provenance 读取所需 plan_version。
    c.exec("ALTER TABLE formations ADD COLUMN IF NOT EXISTS plan_id TEXT NOT NULL DEFAULT ''");
    c.exec('ALTER TABLE formations ADD COLUMN IF NOT EXISTS plan_version BIGINT NOT NULL DEFAULT 1');
    conn = c;
  } catch (error) {
    t.skip(`隔离 PG 不可用，跳过 AP4 PG 集成：${(error as Error).message.slice(0, 200)}`);
  }
  return conn as PgConnection;
};

const runBody = (runId: string, workId: string) => JSON.stringify({
  runId, workId, appId: 'app-1', appVersion: '1', releaseDigest: DIGEST_G, planDigest: DIGEST_G,
  inputDigest: DIGEST_I, input: {}, model: null, dispatchedThrough: null, result: null,
  knowledge: {
    snapshotDigest: SNAP, total: 1, pluginId: 'p1', projectId: PROJECT, orgId: ORG,
    region: 'CN', scenario: 'S1', boundAt: NOW,
  },
  snapshot: {
    runId, state: 'SUCCEEDED', revision: 1, cancelRequested: false, fencingToken: 0,
    barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
  },
  createdAt: NOW, updatedAt: NOW,
});

const qcVerdictOf = (decision: 'approve' | 'request_revision', _revision: number, receiptId: string): string => JSON.stringify({
  qcVerdict: {
    schemaVersion: 'collaboration-qc-verdict/v1', decisionId: `dec-${receiptId}`, decision,
    verdict: decision === 'approve' ? 'APPROVED' : 'REQUEST_REVISION',
    targetRevision: AUDITED_REVISION, targetSha256: SHA, targetReceiptId: `rev-rcpt-${AUDITED_REVISION}`,
    receiptId, reportDigest: DIGEST_K, reviewAttemptId: ATTEMPT, planId: 'plan-1',
    actorId: 'qc-1', roleId: 'dm-qc', decidedAt: NOW,
  },
});

const seed = (c: PgConnection): void => {
  const exec = (sql: string) => c.prepare(sql).run();
  exec(`INSERT INTO projects(project_id, body) VALUES('${PROJECT}','{}')`);
  exec(`INSERT INTO works(work_id, project_id, app_id, app_version, state, body, created_at, updated_at)
        VALUES('${WORK}','${PROJECT}','app-1','1','ACTIVE','{"workId":"${WORK}","projectId":"${PROJECT}"}','${NOW}','${NOW}'),
              ('work-c1','${PROJECT}','app-1','1','ACTIVE','{"workId":"work-c1","projectId":"${PROJECT}"}','${NOW}','${NOW}')`);
  for (const [runId, workId] of [[RUN, WORK], [CONSUMER_RUN, 'work-c1']]) {
    c.prepare(`INSERT INTO runs(run_id, work_id, app_id, app_version, release_digest, plan_digest, state, revision, input_digest, input_body, body, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      runId, workId, 'app-1', '1', DIGEST_G, DIGEST_G, 'SUCCEEDED', 1, DIGEST_I, '{}', runBody(runId, workId), NOW, NOW,
    );
  }
  c.prepare(`INSERT INTO run_artifacts(run_id, name, digest, bytes, media_type, sealed_path, sealed_at, created_at)
             VALUES(?,?,?,?,?,?,?,?)`).run(RUN, 'workspace/run-1/revisions/5/final.json', SHA, 3, 'application/json', 'workspace/run-1/revisions/5/final.json', NOW, NOW);
  exec(`INSERT INTO review_attempts(attempt_id, plan_id, tenant_id, project_id, artifact_id, formation_id, idempotency_key, state, staging_dir, reservation_key, fence_token, fence_epoch, created_at)
        VALUES('${ATTEMPT}','plan-1','${ORG}','${PROJECT}','${ARTIFACT}','${FORMATION}','attempt:${ATTEMPT}','APPROVED','workspace/${RUN}/attempts/${ATTEMPT}/staging','attempt:${ATTEMPT}','fence-1',1,'${NOW}')`);
  exec(`INSERT INTO formations(formation_id, work_id, run_id, scenario_id, formation_kind, plan_revision, state, created_at, updated_at, plan_id, plan_version)
        VALUES('${FORMATION}','${WORK}','${RUN}','S1','coauthor',1,'DONE','${NOW}','${NOW}','plan-1',1)`);
  exec(`INSERT INTO formation_steps(formation_id, step_id, role_id, kind, depends_on, position, state, active_run_id, attempts, updated_at)
        VALUES('${FORMATION}','lead','clinical.dm-programmer','work','[]',1,'DONE','${RUN}',1,'${NOW}')`);
  exec(`INSERT INTO formation_step_attempts(formation_id, step_id, attempt, run_id, outcome, claimed_at, settled_at)
        VALUES('${FORMATION}','lead',1,'${RUN}','DONE','${NOW}','${NOW}')`);
  // 真实协作形状（K3/K4）：审定制品版本 R=5（已物化 revision 行，权威回执 rev-rcpt-5）；
  // QC 是独立流水、存储序号占 R+1=6，但 payload.qcVerdict 明确批准目标 targetRevision=5/SHA/rev-rcpt-5。
  exec(`INSERT INTO collaboration_revisions(plan_id, tenant_id, project_id, artifact_id, revision, idempotency_key, receipt_id, receipt_type, stage, attempt_id, artifact_path, artifact_sha256, parent_receipt_id, fence_token, payload, created_at)
        VALUES('plan-1','${ORG}','${PROJECT}','${ARTIFACT}',${AUDITED_REVISION},'cr:${AUDITED_REVISION}','rev-rcpt-${AUDITED_REVISION}','revision','MATERIALIZED','${ATTEMPT}','workspace/run-1/revisions/5/final.json','${SHA}',NULL,'fence-1','{}','${NOW}')`);
  c.prepare(`INSERT INTO collaboration_revisions(plan_id, tenant_id, project_id, artifact_id, revision, idempotency_key, receipt_id, receipt_type, stage, attempt_id, artifact_path, artifact_sha256, parent_receipt_id, fence_token, payload, created_at)
             VALUES('plan-1',?,?,?,?,'cr:qc:6','qc-rev-6','qc','APPROVED',?,'workspace/run-1/revisions/5/final.json',?,'rev-rcpt-5','fence-1',?,?)`).run(
    ORG, PROJECT, ARTIFACT, AUDITED_REVISION + 1, ATTEMPT, SHA, qcVerdictOf('approve', AUDITED_REVISION, 'qc-rev-6'), NOW,
  );
  // 已占号：协作物化（5）与 QC 流水（6）均已占 delivery_revision_allocations，终稿回执必须取下一序号 7。
  for (const [revision, key, issuance, receiptId] of [
    [AUDITED_REVISION, `cr:${AUDITED_REVISION}`, `plan-1:revision:${AUDITED_REVISION}`, `rev-rcpt-${AUDITED_REVISION}`],
    [AUDITED_REVISION + 1, 'cr:qc:6', 'plan-1:qc:6', 'qc-rev-6'],
  ] as const) {
    c.prepare(`INSERT INTO delivery_revision_allocations(tenant_id, project_id, artifact_id, revision, idempotency_key, issuance_key, receipt_id, content_sha256, allocated_at, fence_token)
               VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ORG, PROJECT, ARTIFACT, revision, key, issuance, receiptId, SHA, NOW, 'fence-1');
  }
  exec(`INSERT INTO delivery_eligibility(eligibility_id, tenant_id, project_id, artifact_id, revision, review_attempt_id, state, frozen_at, snapshot_digest, created_at)
        VALUES('elg-1','${ORG}','${PROJECT}','${ARTIFACT}',${AUDITED_REVISION},'${ATTEMPT}','ELIGIBLE','${NOW}','${SNAP}','${NOW}')`);
};

const storeOf = (c: PgConnection): DeliveryFinalReceiptStorePort => ({
  deliveryRevisionAllocateMax: (identity) => deliveryRevisionAllocateMax(c, identity),
  deliveryFinalReceiptIssue: (input) => deliveryFinalReceiptIssueAtomic(c, input),
  deliveryFinalReceiptGet: (receiptId) => deliveryFinalReceiptGet(c, receiptId),
  deliveryFinalReceiptGetByIdempotencyKey: (key) => deliveryFinalReceiptGetByIdempotencyKey(c, key),
  deliveryFinalReceiptLatestByArtifact: (identity) => deliveryFinalReceiptLatestByArtifact(c, identity),
  deliveryFinalReceiptTransition: (receiptId, change) => deliveryFinalReceiptTransition(c, receiptId, change),
  deliveryEligibilityAppend: (row) => deliveryEligibilityAppend(c, row),
  deliveryOutboxAppend: (row) => deliveryOutboxAppend(c, row),
});

const PRINCIPAL = { actorId: 'operator1', kind: 'operator' as const, orgId: ORG, region: 'CN' };
const GRANT_INPUT = {
  projectId: PROJECT, artifactId: ARTIFACT, revision: AUDITED_REVISION, artifactSha256: SHA,
  consumerRunId: CONSUMER_RUN, purpose: 'scoring', expiresAt: FUTURE, idempotencyKey: 'grant-key-1',
};
const ISSUE_REQUEST = {
  scope: { orgId: ORG, regionId: 'CN', projectId: PROJECT, sceneId: 'S1', formationVersion: '1' },
  tenantId: ORG, artifactId: ARTIFACT, producerRunId: RUN, formationId: FORMATION, reviewAttemptId: ATTEMPT,
  declaredTerminalState: 'COMPLETE' as const, receiptType: 'final' as const, submissionId: 'sub-1',
  artifact: { path: 'workspace/run-1/revisions/5/final.json', sha256: SHA, sizeBytes: 3, mediaType: 'application/json' },
  digests: { guidance: DIGEST_G, knowledgeManifest: DIGEST_K, input: DIGEST_I },
  eligibility: { frozenAt: NOW, snapshotDigest: SNAP },
  consumer: { consumerRunId: CONSUMER_RUN, purpose: 'scoring' as const, authorized: true },
  producer: { roleId: 'clinical.dm-programmer', modelId: 'm-1' },
};

test('PG 正向：同版 ACTIVE QC + 审定 revision grant → AP 签发 → 消费 → 撤回拒消费 + 审计落库', (t) => {
  const c = pg(t);
  seed(c);
  const grants = createConsumerGrantService({
    db: c, authorize: () => undefined, now: () => NOW, uuid: () => 'g1',
  });
  const granted = grants.grant(PRINCIPAL, GRANT_INPUT);
  assert.equal(granted.grant.revision, AUDITED_REVISION);
  assert.equal(granted.grant.state, 'ACTIVE');
  const auditRows = () => c.prepare('SELECT actor, action, target FROM audit_events ORDER BY sequence').all() as Array<Record<string, unknown>>;
  assert.equal(auditRows().length, 1);
  assert.equal(auditRows()[0].action, 'DELIVERY_CONSUMER_GRANT_ISSUED');

  const { service } = createFinalReceiptProductionSystem({ store: storeOf(c), db: c, now: () => NOW });
  const issued = service.issueFinalReceipt(ISSUE_REQUEST);
  // 外部/审定 revision = R=5；存储回执序号与审定版解耦：5/6 已占号，终稿回执事务串行取下一序号 7。
  assert.equal(issued.revision, AUDITED_REVISION);
  const row = c.prepare('SELECT revision, receipt_type FROM delivery_final_receipts WHERE receipt_id=?').get(issued.receiptId) as { revision: string | number; receipt_type: string };
  assert.equal(Number(row.revision), AUDITED_REVISION + 2);
  assert.equal(row.receipt_type, 'final');
  assert.equal(issued.receipt.identity.revision, AUDITED_REVISION + 2);
  assert.equal(issued.receipt.parentReceiptId, `rev-rcpt-${AUDITED_REVISION}`);
  const consumed = service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAP,
    expectedRevision: AUDITED_REVISION,
  });
  assert.equal(consumed.sha256, SHA);
  assert.equal(consumed.receipt.identity.revision, AUDITED_REVISION + 2);
  // 外部 revision 指存储序号（7）而非审定版（5）→ 拒（禁止以存储序号冒充审定版）。
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAP,
    expectedRevision: AUDITED_REVISION + 2,
  }), (error: unknown) => error instanceof PlatformError && error.code === 'FINAL_RECEIPT_CONFLICT');

  grants.revoke(PRINCIPAL, granted.grant.grantId, { reason: 'withdrawn' });
  assert.equal(auditRows().length, 2);
  assert.equal(auditRows()[1].action, 'DELIVERY_CONSUMER_GRANT_REVOKED');
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAP,
  }), (error: unknown) => error instanceof PlatformError && /consumer-grant/.test(error.message));

  // 退回覆盖旧批：既有 grant 仍 ACTIVE，但最新 QC 行明确 request_revision 目标 R=5 → 旧批准被覆盖，
  // 旧批不得再消费/再授权（不信旧 ACTIVE 批准存在性）。
  const grant2 = grants.grant(PRINCIPAL, { ...GRANT_INPUT, idempotencyKey: 'grant-key-2' });
  assert.equal(grant2.grant.revision, AUDITED_REVISION);
  c.prepare(`INSERT INTO collaboration_revisions(plan_id, tenant_id, project_id, artifact_id, revision, idempotency_key, receipt_id, receipt_type, stage, attempt_id, artifact_path, artifact_sha256, parent_receipt_id, fence_token, payload, created_at)
             VALUES('plan-1',?,?,?,?,'cr:qc:7','qc-rev-7','qc','REVISE',?,'workspace/run-1/revisions/5/final.json',?,'rev-rcpt-5','fence-1',?,?)`).run(
    ORG, PROJECT, ARTIFACT, AUDITED_REVISION + 2, ATTEMPT, SHA, qcVerdictOf('request_revision', AUDITED_REVISION, 'qc-rev-7'), NOW,
  );
  assert.throws(() => grants.grant(PRINCIPAL, { ...GRANT_INPUT, idempotencyKey: 'grant-key-3' }),
    (error: unknown) => error instanceof PlatformError && /qc-seal/.test(error.message));
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: CONSUMER_RUN, currentSnapshotDigest: SNAP,
  }), (error: unknown) => error instanceof PlatformError && /qc-seal/.test(error.message));
});

test('PG 反例：审计触发器失败 → grant 插入随同事务原子回滚（零残留）', (t) => {
  const c = pg(t);
  const before = Number((c.prepare('SELECT count(*) AS n FROM delivery_consumer_grants').get() as { n: string | number }).n);
  c.exec(`CREATE OR REPLACE FUNCTION test_fail_consumer_grant_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'TEST_AUDIT_WRITE_FAILED'; END $$;`);
  c.exec('DROP TRIGGER IF EXISTS test_fail_consumer_grant_audit ON audit_events');
  c.exec(`CREATE TRIGGER test_fail_consumer_grant_audit BEFORE INSERT ON audit_events
          FOR EACH ROW EXECUTE FUNCTION test_fail_consumer_grant_audit()`);
  const grants = createConsumerGrantService({ db: c, authorize: () => undefined, now: () => NOW, uuid: () => 'g2' });
  assert.throws(() => grants.grant(PRINCIPAL, { ...GRANT_INPUT, idempotencyKey: 'grant-key-audit-fail' }));
  const after = Number((c.prepare('SELECT count(*) AS n FROM delivery_consumer_grants').get() as { n: string | number }).n);
  assert.equal(after, before);
  c.exec('DROP TRIGGER IF EXISTS test_fail_consumer_grant_audit ON audit_events');
});
