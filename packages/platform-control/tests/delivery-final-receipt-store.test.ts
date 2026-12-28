/** EL-03 FinalReceipt v1 存储端口定点测试（架构基础层）：
 *  - 内存实现（InMemoryDeliveryFinalReceiptStore）：无 PG 也必跑；
 *  - PG 合同（src/pg/store/delivery-final-receipt.ts）：连隔离实例本例专属 schema，默认灌
 *    control-schema.sql 后在本测试内真实执行 pg/migrations/el-03-final-receipt.sql（证明 DDL
 *    真实迁移加载，而非文件在场即当已执行），隔离实例不可用整段 skip。
 *  覆盖 AC：原子签发+outbox 同事务、读取最新（含撤回）、重复幂等、跨重启版本不复用（唯一约束）、
 *  write-once、资格冻结留痕（评审冻结 vs 放行复验按 reviewAttempt 区分）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import {
  deliveryEligibilityAppend,
  deliveryFinalReceiptInsert,
  deliveryFinalReceiptIssueAtomic,
  deliveryFinalReceiptLatestByArtifact,
  deliveryFinalReceiptTransition,
  deliveryOutboxAppend,
  deliveryRevisionAllocateMax,
  deliveryRevisionAllocationInsert,
} from '../src/pg/store/delivery-final-receipt.js';
import { openFinalReceiptFenceScope, registerFinalReceiptFenceToken } from '../src/delivery/final-receipt-fence.js';
import {
  InMemoryDeliveryFinalReceiptStore,
  type DeliveryFinalReceiptIssueInput,
} from '../src/delivery/final-receipt-store.js';
import { deriveReceiptIdempotencyKey, digestCanonical } from '../src/delivery/final-receipt.js';
import { PlatformError } from '../src/registry.js';

const NOW = '2026-12-22T00:00:00.000Z';
const HEX = (prefix: string): string => (prefix + '0'.repeat(64)).slice(0, 64);

const assertErrorCode = (fn: () => unknown, code: string): void => {
  try {
    fn();
  } catch (error) {
    if (error instanceof PlatformError && error.code === code) return;
    throw new Error(`expected PlatformError ${code}, got: ${String(error)}`);
  }
  throw new Error(`expected PlatformError ${code}, but nothing thrown`);
};

const receiptInput = (overrides: {
  keySuffix?: string;
  issuanceKey?: string;
  revision?: number;
  artifactSha?: string;
  tenantId?: string;
  projectId?: string;
  artifactId?: string;
  receiptId?: string;
  /** 显式复用某次真实提交的派生键（同键不同载荷负例用）；缺省按契约派生。 */
  idempotencyKey?: string;
}): DeliveryFinalReceiptIssueInput => {
  const tenantId = overrides.tenantId ?? 'tenant-1';
  const projectId = overrides.projectId ?? 'proj-1';
  const artifactId = overrides.artifactId ?? 'artifact-1';
  const revision = overrides.revision ?? 1;
  const sha = overrides.artifactSha ?? HEX('aa');
  const scope = { orgId: 'org-1', regionId: 'region-1', projectId, sceneId: 'scene-1', formationVersion: 'v1' };
  // CR-R02：幂等键必须按 final-receipt.ts:422 契约真实派生（scope+type+revision+sha+producerRunId），
  // 禁止 HEX 伪键；不同 overrides（revision/sha 等）自然得到不同键。
  const idempotencyKey = overrides.idempotencyKey ?? deriveReceiptIdempotencyKey({
    scope,
    receiptType: 'final' as const,
    revision,
    artifactSha256: sha,
    producerRunId: 'run-lead-1',
  });
  const receiptId = overrides.receiptId ?? `rcpt-${revision}-${overrides.keySuffix ?? '1'}`;
  const receipt = {
    schemaVersion: 'final-receipt/v1' as const,
    receiptId,
    idempotencyKey,
    scope,
    identity: { tenantId, projectId, artifactId, revision },
    producerRunId: 'run-lead-1',
    formationId: 'formation-1',
    reviewAttemptId: 'review-attempt-1',
    consumer: { consumerRunId: null, purpose: 'scoring' as const, authorized: false },
    receiptType: 'final' as const,
    revision,
    artifactId,
    allocation: { tenantId, projectId, artifactId, revision, monotonic: true as const },
    issuance: { key: overrides.issuanceKey ?? 'issuance-1', issuedOnce: true as const },
    eligibility: { state: 'ELIGIBLE' as const, frozenAt: NOW, recheckedAt: NOW, snapshotDigest: HEX('cc') },
    fenceToken: 'fence-1',
    parentReceiptId: null,
    producer: { roleId: 'clinical.dm', producerRunId: 'run-lead-1', trustedSource: 'server' as const, modelId: 'model-1' },
    artifact: { path: 'works/draft-r1.md', sha256: sha, sizeBytes: 10, mediaType: 'text/markdown' },
    digests: { guidance: digestCanonical({ g: 1 }), knowledgeManifest: digestCanonical({ k: 1 }), input: digestCanonical({ i: 1 }) },
    terminalState: 'COMPLETE' as const,
    state: 'ACTIVE' as const,
    previousState: null,
    createdAt: NOW,
    stateChangedAt: null,
    revokedBy: null,
    revokedReason: null,
    supersedes: null,
    outboxEventId: `evt-${revision}-${overrides.keySuffix ?? '1'}`,
  };
  const allocation = {
    tenantId, projectId, artifactId, revision,
    idempotencyKey, issuanceKey: receipt.issuance.key, receiptId,
    contentSha256: sha, allocatedAt: NOW, fenceToken: 'fence-1',
  };
  const outbox = {
    outboxEventId: receipt.outboxEventId, aggregateId: receiptId, eventType: 'final-receipt.issued',
    idempotencyKey, payload: `{"receiptId":"${receiptId}"}`, state: 'PENDING' as const,
    createdAt: NOW, deliveredAt: null,
  };
  return { allocation, receipt, outbox };
};

// ── 内存实现（无 PG 必跑） ──────────────────────────────────────────────

test('内存：原子签发成功，读取最新与按幂等键读取一致', () => {
  const store = new InMemoryDeliveryFinalReceiptStore();
  const input = receiptInput({});
  const issue = store.deliveryFinalReceiptIssue(input);
  assert.equal(issue.replayed, false);
  assert.equal(store.deliveryRevisionAllocateMax({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 1);
  const got = store.deliveryFinalReceiptGet(issue.receiptId);
  const latest = store.deliveryFinalReceiptLatestByArtifact({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' });
  const byKey = store.deliveryFinalReceiptGetByIdempotencyKey(input.receipt.idempotencyKey);
  assert.ok(got && latest && byKey);
  assert.equal(got.receiptDigest, issue.receiptDigest);
  assert.equal(latest.receipt.receiptId, issue.receiptId);
  assert.equal(byKey.receipt.receiptId, issue.receiptId);
  assert.equal(got.receipt.state, 'ACTIVE');
});

test('内存：重复签发幂等重放；同键不同内容 ISSUANCE_CONFLICT；签发键复用 IDEMPOTENCY_KEY_REUSED', () => {
  const store = new InMemoryDeliveryFinalReceiptStore();
  const first = receiptInput({});
  store.deliveryFinalReceiptIssue(first);
  const replay = store.deliveryFinalReceiptIssue(receiptInput({}));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  // 同键（首次提交的真实派生键）不同载荷 → ISSUANCE_CONFLICT，不覆盖。
  // 载荷差异取幂等键覆盖之外的字段（reviewAttemptId）：改 sha 会先被契约键校验拒绝（另一负例）。
  const tampered = receiptInput({ idempotencyKey: first.receipt.idempotencyKey });
  const misalignedPayload = {
    ...tampered,
    receipt: { ...tampered.receipt, reviewAttemptId: 'review-attempt-OTHER' },
  };
  assertErrorCode(() => store.deliveryFinalReceiptIssue(misalignedPayload), 'ISSUANCE_CONFLICT');
  // 新派生键（不同内容）但复用首次提交的签发键 → IDEMPOTENCY_KEY_REUSED。
  assertErrorCode(
    () => store.deliveryFinalReceiptIssue(receiptInput({ artifactSha: HEX('cc'), issuanceKey: 'issuance-1' })),
    'IDEMPOTENCY_KEY_REUSED',
  );
});

test('内存：同修订重签 FINAL_RECEIPT_CONFLICT，版本不复用；签发身份错配 FINAL_RECEIPT_INVALID', () => {
  const store = new InMemoryDeliveryFinalReceiptStore();
  store.deliveryFinalReceiptIssue(receiptInput({ revision: 1 }));
  // 不同派生键（不同内容）+ 不同签发键，但同 (tenant,project,artifact,revision) 已有回执 → FINAL_RECEIPT_CONFLICT。
  assertErrorCode(
    () => store.deliveryFinalReceiptIssue(receiptInput({ revision: 1, artifactSha: HEX('dd'), issuanceKey: 'issuance-x', receiptId: 'rcpt-other' })),
    'FINAL_RECEIPT_CONFLICT',
  );
  assert.equal(store.deliveryRevisionAllocateMax({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 1);
  const bad = receiptInput({});
  const misaligned = {
    ...bad,
    receipt: { ...bad.receipt, identity: { ...bad.receipt.identity, tenantId: 'tenant-OTHER' } },
  };
  assertErrorCode(() => store.deliveryFinalReceiptIssue(misaligned), 'FINAL_RECEIPT_INVALID');
});

test('内存：撤回后最新可查（含 REVOKED）；终态再迁移冲突', () => {
  const store = new InMemoryDeliveryFinalReceiptStore();
  const issue = store.deliveryFinalReceiptIssue(receiptInput({}));
  const revoked = store.deliveryFinalReceiptTransition(issue.receiptId, { to: 'REVOKED', actor: 'op-1', reason: 'qa-revoke', at: NOW });
  assert.equal(revoked.receipt.state, 'REVOKED');
  assert.equal(revoked.receipt.previousState, 'ACTIVE');
  const latest = store.deliveryFinalReceiptLatestByArtifact({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' });
  assert.ok(latest && latest.receipt.state === 'REVOKED' && latest.receipt.revokedBy === 'op-1');
  assertErrorCode(
    () => store.deliveryFinalReceiptTransition(issue.receiptId, { to: 'SUPERSEDED', actor: 'op-1', reason: 'again', at: NOW }),
    'FINAL_RECEIPT_CONFLICT',
  );
});

test('内存：资格按 reviewAttempt 留痕幂等追加（评审冻结与放行复验分行，晚到不覆写）', () => {
  const store = new InMemoryDeliveryFinalReceiptStore();
  const row = (attempt: string, state: 'ELIGIBLE' | 'INELIGIBLE') => ({
    eligibilityId: `elg-${attempt}`, tenantId: 't', projectId: 'p', artifactId: 'a', revision: 1,
    reviewAttemptId: attempt, state, frozenAt: NOW, snapshotDigest: HEX('dd'),
    recheckedAt: null, validUntil: null, supersededByAttempt: null, createdAt: NOW,
  });
  assert.deepEqual(store.deliveryEligibilityAppend(row('r1', 'ELIGIBLE')), { appended: true });
  assert.deepEqual(store.deliveryEligibilityAppend(row('r1', 'ELIGIBLE')), { appended: false });
  assert.deepEqual(store.deliveryEligibilityAppend(row('r2', 'INELIGIBLE')), { appended: true });
});

// ── PG 合同（隔离实例；不可用整段 skip） ────────────────────────────────

const EL03_SQL = readFileSync(fileURLToPath(new URL('../pg/migrations/el-03-final-receipt.sql', import.meta.url)), 'utf8');
let conn: PgConnection | undefined;

/** 懒初始化：首个 PG 用例建本例 schema 并真实执行迁移 DDL；隔离实例不可用则 skip 该用例。 */
const pg = (t: TestContext): PgConnection => {
  if (conn !== undefined) return conn;
  try {
    const url = openFixtureSchemaUrl(t, 'elfr', { schemaFiles: ['control-schema.sql'] });
    const connection = new PgConnection(url);
    connection.exec(EL03_SQL);
    conn = connection;
  } catch (error) {
    t.skip(`隔离 PG 不可用，跳过 PG 合同段：${(error as Error).message.slice(0, 200)}`);
  }
  return conn as PgConnection;
};

/** 生产写围栏（EL03B1）：存储层原子签发必须在同连接事务围栏内登记一次性完整 token 才放行。
 *  夹具按生产同款顺序：开作用域（expectedRevision＝本次分配号）→ 登记 token（与输入 fenceToken 全等）→ 原子签发。 */
const issueWithFence = (c: PgConnection, input: DeliveryFinalReceiptIssueInput): ReturnType<typeof deliveryFinalReceiptIssueAtomic> => {
  const identity = {
    tenantId: input.allocation.tenantId,
    projectId: input.allocation.projectId,
    artifactId: input.allocation.artifactId,
  };
  return openFinalReceiptFenceScope(c, identity, input.allocation.revision, () => {
    registerFinalReceiptFenceToken(c, identity, input.allocation.fenceToken, input.allocation.revision);
    return deliveryFinalReceiptIssueAtomic(c, input);
  });
};

test('PG：迁移真实建表（四表在场）', (t) => {
  const c = pg(t);
  for (const table of ['delivery_revision_allocations', 'delivery_final_receipts', 'delivery_eligibility', 'delivery_outbox']) {
    const row = c.prepare('SELECT to_regclass(?) AS oid').get(table) as { oid?: string | null };
    assert.ok(row.oid != null, `missing table ${table}`);
  }
});

test('PG：原子签发+outbox 同事务可见；重复幂等；同键异内容/签发键复用拒绝', (t) => {
  const c = pg(t);
  const identity = { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' };
  const input = receiptInput({ keySuffix: '1' });
  const issue = issueWithFence(c, input);
  assert.equal(issue.replayed, false);
  assert.equal(deliveryRevisionAllocateMax(c, identity), 1);
  const count = () => Number((c.prepare('SELECT count(*) AS n FROM delivery_final_receipts').get() as { n: string | number }).n);
  assert.equal(count(), 1);
  // 重放：生产路径由服务层在进入写路径前按幂等键返回原回执；存储层幂等预检在 deliveryFinalReceiptInsert
  // （围栏是一次性写闸，同一保留号不得二次过闸，故重放/冲突映射直接核对 insert 层）。
  const replay = deliveryFinalReceiptInsert(c, receiptInput({ keySuffix: '1' }));
  assert.equal(replay.replayed, true);
  assert.equal(count(), 1);
  // 同键异内容（同派生幂等键、换 receiptId 使回执摘要不同）→ ISSUANCE_CONFLICT；同签发键换新幂等键 → IDEMPOTENCY_KEY_REUSED。
  assertErrorCode(
    () => deliveryFinalReceiptInsert(c, receiptInput({ keySuffix: '1b' })),
    'ISSUANCE_CONFLICT',
  );
  assertErrorCode(
    () => deliveryFinalReceiptInsert(c, receiptInput({ keySuffix: '2', issuanceKey: 'issuance-1', artifactSha: HEX('cc') })),
    'IDEMPOTENCY_KEY_REUSED',
  );
  assert.equal(count(), 1);
});

test('PG：事务原子性——回滚后回执/分配/outbox 三者皆无；同键重签成功（跨重启不残留半签）', (t) => {
  const c = pg(t);
  const identity = { tenantId: 'tenant-2', projectId: 'proj-2', artifactId: 'artifact-2' };
  const input = () => receiptInput({ keySuffix: '9', issuanceKey: 'issuance-9', receiptId: 'rcpt-rollback', tenantId: 'tenant-2', projectId: 'proj-2', artifactId: 'artifact-2' });
  c.exec('BEGIN');
  try {
    issueWithFence(c, input());
  } finally {
    c.exec('ROLLBACK');
  }
  assert.equal(deliveryRevisionAllocateMax(c, identity), 0);
  assert.equal(deliveryFinalReceiptLatestByArtifact(c, identity), undefined);
  const outbox = c.prepare('SELECT count(*) AS n FROM delivery_outbox WHERE aggregate_id=?').get('rcpt-rollback') as { n: string | number };
  assert.equal(Number(outbox.n), 0);
  const issue = issueWithFence(c, input());
  assert.equal(issue.replayed, false);
});

test('PG：write-once 触发器——内容列 UPDATE 与 DELETE 一律拒绝', (t) => {
  const c = pg(t);
  const issue = issueWithFence(c, receiptInput({ keySuffix: '3', issuanceKey: 'issuance-3', receiptId: 'rcpt-wonce', tenantId: 'tenant-wonce', projectId: 'proj-wonce', artifactId: 'artifact-wonce' }));
  assert.equal(issue.replayed, false);
  assert.throws(() => {
    c.prepare('UPDATE delivery_final_receipts SET artifact_sha256=? WHERE receipt_id=?').run(HEX('ee'), 'rcpt-wonce');
  }, /FINAL_RECEIPT_(WRITE_ONCE|INVALID|CONFLICT)/);
  assert.throws(() => {
    c.prepare('DELETE FROM delivery_final_receipts WHERE receipt_id=?').run('rcpt-wonce');
  }, /FINAL_RECEIPT_(WRITE_ONCE|CONFLICT)/);
});

test('PG：撤回后最新可查（REVOKED + previousState），终态再迁移冲突', (t) => {
  const c = pg(t);
  const identity = { tenantId: 'tenant-3', projectId: 'proj-3', artifactId: 'artifact-3' };
  const issue = issueWithFence(c, receiptInput({ keySuffix: '4', issuanceKey: 'issuance-4', receiptId: 'rcpt-revoke', tenantId: 'tenant-3', projectId: 'proj-3', artifactId: 'artifact-3' }));
  const revoked = deliveryFinalReceiptTransition(c, issue.receiptId, { to: 'REVOKED', actor: 'op-1', reason: 'qa-revoke', at: NOW });
  assert.equal(revoked.receipt.state, 'REVOKED');
  assert.equal(revoked.receipt.previousState, 'ACTIVE');
  assert.equal(revoked.receipt.revokedReason, 'qa-revoke');
  const latest = deliveryFinalReceiptLatestByArtifact(c, identity);
  assert.ok(latest && latest.receipt.state === 'REVOKED');
  assertErrorCode(
    () => deliveryFinalReceiptTransition(c, issue.receiptId, { to: 'SUPERSEDED', actor: 'op-1', reason: 'again', at: NOW }),
    'FINAL_RECEIPT_CONFLICT',
  );
});

test('PG：同修订换键重签 FINAL_RECEIPT_CONFLICT；资格按尝试留痕幂等（评审冻结 vs 放行复验分行）', (t) => {
  const c = pg(t);
  const base = receiptInput({ keySuffix: '5', issuanceKey: 'issuance-5', receiptId: 'rcpt-dup-id', tenantId: 'tenant-5', projectId: 'proj-5', artifactId: 'artifact-5' });
  issueWithFence(c, base);
  // 同修订换「新幂等键」重签：插入层按身份唯一拒绝（围栏下同一保留号本身不得二次过闸）。
  assertErrorCode(
    () => deliveryFinalReceiptInsert(c, receiptInput({
      keySuffix: '6', issuanceKey: 'issuance-6', receiptId: 'rcpt-dup-id-2', idempotencyKey: HEX('99'),
      tenantId: 'tenant-5', projectId: 'proj-5', artifactId: 'artifact-5',
    })),
    'FINAL_RECEIPT_CONFLICT',
  );
  const row = (attempt: string) => ({
    eligibilityId: `elg-pg-${attempt}`, tenantId: 't', projectId: 'p', artifactId: 'a', revision: 1,
    reviewAttemptId: attempt, state: 'ELIGIBLE' as const, frozenAt: NOW, snapshotDigest: HEX('dd'),
    recheckedAt: null, validUntil: null, supersededByAttempt: null, createdAt: NOW,
  });
  assert.deepEqual(deliveryEligibilityAppend(c, row('r1')), { appended: true });
  assert.deepEqual(deliveryEligibilityAppend(c, row('r1')), { appended: false });
  assert.deepEqual(deliveryEligibilityAppend(c, row('r2')), { appended: true });
  const rows = c.prepare('SELECT count(*) AS n FROM delivery_eligibility WHERE artifact_id=?').get('a') as { n: string | number };
  assert.equal(Number(rows.n), 2);
  const outboxRow = {
    outboxEventId: 'evt-ob-1', aggregateId: 'rcpt-dup-id', eventType: 'final-receipt.issued',
    idempotencyKey: HEX('k1'), payload: '{}', state: 'PENDING' as const, createdAt: NOW, deliveredAt: null,
  };
  assert.deepEqual(deliveryOutboxAppend(c, outboxRow), { appended: true });
  assert.deepEqual(deliveryOutboxAppend(c, outboxRow), { appended: false });
});

test('PG：allocation 唯一约束冲突映射（同幂等键=ISSUANCE_CONFLICT，同身份修订=FINAL_RECEIPT_CONFLICT）', (t) => {
  const c = pg(t);
  const input = receiptInput({ keySuffix: '7', issuanceKey: 'issuance-7', receiptId: 'rcpt-alloc', tenantId: 'tenant-7', projectId: 'proj-7', artifactId: 'artifact-7' });
  issueWithFence(c, input);
  assertErrorCode(
    // 只撞幂等键唯一索引（issuance_key 换新，避免两个唯一约束同时命中时 PG 先报 issuance_key）。
    () => deliveryRevisionAllocationInsert(c, { ...input.allocation, revision: 2, issuanceKey: 'issuance-7-dup', receiptId: null }),
    'ISSUANCE_CONFLICT',
  );
  assertErrorCode(
    () => deliveryRevisionAllocationInsert(c, { ...input.allocation, idempotencyKey: HEX('f7'), issuanceKey: 'issuance-7b', receiptId: null }),
    'FINAL_RECEIPT_CONFLICT',
  );
});
