/** EL-03 AP3 消费授权账本（非 PG 模拟 DB）：生产默认来源走签发授权→签发回执→消费→
 *  幂等重放→撤回→拒消费；覆盖模型/跨租户/跨项目/过期/错误版本/缺审计/唯一冲突反例。
 *  合成数据，无真实业务数据；PG 迁移只写不跑。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import type { Principal } from '../src/policy.js';
import { installFinalReceiptPgMock, createMockPgPlatformStore } from './final-receipt-pg-fixture.js';
import { receiptStoreSelect, receiptStoreCommand } from './final-receipt-memory-sql.js';

// EL03B5：生产签发入口只认真实 PgPlatformStore 绑定的受控写入器（同连接事务围栏）。
// 受控连接桩必须先于任何 src 模块加载注册，故 src 模块一律在此之后动态导入。
await installFinalReceiptPgMock();
const { PlatformError } = await import('../src/registry.js');
const { LocalOperatorPolicy } = await import('../src/policy.js');
const { PlatformControlService } = await import('../src/service.js');
const { createWorkbenchServer } = await import('../src/http.js');
const { createServerFinalReceiptSources } = await import('../src/delivery/final-receipt-sources.js');
const { createConsumerGrantService } = await import('../src/delivery/consumer-grant-service.js');
const { consumerGrantInsert } = await import('../src/delivery/consumer-grant-store.js');

process.env.DELIVERY_FINAL_RECEIPT_V1 = '1';

const ORG = 'ORG1';
const PROJECT = 'P1';
const ARTIFACT = 'art-1';
const SHA = 'a'.repeat(64);
const SHA2 = 'f'.repeat(64);
const SNAP = 'b'.repeat(64);
const DIGEST_G = 'c'.repeat(64);
const DIGEST_K = 'd'.repeat(64);
const DIGEST_I = 'e'.repeat(64);
const RUN = 'run-p1';
const ATTEMPT = 'attempt-1';
const FORMATION = 'formation-a';
const WORK = 'work-1';
const NOW = '2026-12-22T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const principal: Principal = { actorId: 'operator1', kind: 'operator', orgId: ORG, region: 'CN' };
const otherTenant: Principal = { actorId: 'operator2', kind: 'operator', orgId: 'ORG2', region: 'CN' };
const modelPrincipal = { actorId: 'model-agent', kind: 'model', orgId: ORG, region: 'CN' } as unknown as Principal;

interface TestState {
  runs: Record<string, Record<string, unknown>>;
  works: Record<string, Record<string, unknown>>;
  attempt: Record<string, unknown>;
  bindings: Array<Record<string, unknown>>;
  formation: Record<string, unknown>;
  step: Record<string, unknown>;
  tenant: Record<string, unknown>;
  eligibility: Array<Record<string, unknown>>;
  revisions: Array<Record<string, unknown>>;
  artifacts: Array<Record<string, unknown>>;
  projects: Array<Record<string, unknown>>;
  grants: Array<Record<string, unknown>>;
  audits: Array<{ actor: string; action: string; target: string; details: unknown }>;
  failAudit?: boolean;
}

const runRecord = (runId: string, workId: string, projectId: string) => ({
  runId,
  workId,
  appId: 'app-1',
  appVersion: '1',
  releaseDigest: DIGEST_G,
  planDigest: DIGEST_G,
  inputDigest: DIGEST_I,
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  knowledge: {
    snapshotDigest: SNAP, total: 1, pluginId: 'p1', projectId, orgId: ORG, region: 'CN', scenario: 'S1', boundAt: NOW,
  },
  snapshot: {
    runId, state: 'SUCCEEDED', revision: 1, cancelRequested: false, fencingToken: 0,
    barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
  },
  createdAt: NOW,
  updatedAt: NOW,
});

const revisionRow = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, revision: 1,
  idempotency_key: 'cr:rev:1', receipt_id: 'rev-1', receipt_type: 'revision', stage: 'MATERIALIZED',
  attempt_id: ATTEMPT, artifact_path: 'workspace/run-p1/revisions/1/final.json', artifact_sha256: SHA,
  parent_receipt_id: null, fence_token: 'fence-1', payload: '{}', created_at: NOW, ...patch,
});
const qcRevisionRow = (options: {
  revision?: number; targetRevision?: number; sha?: string; decision?: 'approve' | 'request_revision';
  stage?: string; receiptId?: string;
} = {}): Record<string, unknown> => {
  const revision = options.revision ?? 2;
  const targetRevision = options.targetRevision ?? 1;
  const sha = options.sha ?? SHA;
  const decision = options.decision ?? 'approve';
  const stage = options.stage ?? 'APPROVED';
  const receiptId = options.receiptId ?? 'qc-rev-1';
  return {
    plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, revision,
    idempotency_key: `cr:qc:${receiptId}`, receipt_id: receiptId, receipt_type: 'qc', stage,
    attempt_id: ATTEMPT, artifact_path: `workspace/run-p1/revisions/${targetRevision}/final.json`,
    artifact_sha256: sha, parent_receipt_id: `rev-${targetRevision}`, fence_token: 'fence-1', created_at: NOW,
    payload: JSON.stringify({
      qcVerdict: {
        schemaVersion: 'collaboration-qc-verdict/v1', decisionId: `dec-${receiptId}`, decision,
        verdict: decision === 'approve' ? 'APPROVED' : 'REQUEST_REVISION',
        targetRevision, targetSha256: sha, targetReceiptId: `rev-${targetRevision}`, receiptId,
        reportDigest: '9'.repeat(64), reviewAttemptId: ATTEMPT, planId: 'plan-1',
        actorId: 'qc-1', roleId: 'dm-qc', decidedAt: NOW,
      },
    }),
  };
};

const baseState = (): TestState => ({
  runs: {
    [RUN]: runRecord(RUN, WORK, PROJECT),
    'run-c1': runRecord('run-c1', 'work-c1', PROJECT),
    'run-c2': runRecord('run-c2', 'work-c2', PROJECT),
    'run-p2': runRecord('run-p2', 'work-p2', 'P2'),
  },
  works: {
    [WORK]: { workId: WORK, projectId: PROJECT },
    'work-c1': { workId: 'work-c1', projectId: PROJECT },
    'work-c2': { workId: 'work-c2', projectId: PROJECT },
    'work-p2': { workId: 'work-p2', projectId: 'P2' },
  },
  attempt: {
    attempt_id: ATTEMPT, plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT,
    formation_id: FORMATION, idempotency_key: `attempt:${ATTEMPT}`, state: 'APPROVED',
    staging_dir: `workspace/${RUN}/attempts/${ATTEMPT}/staging`, reservation_key: `attempt:${ATTEMPT}`,
    fence_token: 'fence-1', fence_epoch: 1, superseded_by_attempt_id: null, close_reason: null,
    created_at: NOW, closed_at: null,
  },
  bindings: [{ formation_id: FORMATION, step_id: 'lead' }],
  formation: { work_id: WORK, scenario_id: 'S1', plan_version: 1, state: 'DONE' },
  step: { role_id: 'clinical.dm-programmer' },
  tenant: { region: 'CN' },
  eligibility: [{
    tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, review_attempt_id: ATTEMPT,
    revision: 1, state: 'ELIGIBLE', snapshot_digest: SNAP, valid_until: null, created_at: NOW,
  }],
  // 真实协作形状：已物化 R=1（权威回执 rev-1）+ QC 流水 R+1=2 明确批准目标 R=1。
  revisions: [revisionRow(), qcRevisionRow()],
  artifacts: [{ run_id: RUN, name: 'out/final.json', sealed_path: 'out/final.json', digest: SHA }],
  projects: [{ project_id: PROJECT }, { project_id: 'P2' }],
  grants: [],
  audits: [],
});

const GRANT_COLUMNS = [
  'grant_id', 'tenant_id', 'project_id', 'artifact_id', 'revision', 'artifact_sha256', 'consumer_run_id', 'purpose',
  'state', 'idempotency_key', 'authorized_by', 'authorized_at', 'expires_at', 'revoked_by', 'revoked_at', 'revoke_reason',
  'created_at', 'updated_at',
];

/** 非 PG 模拟 DB：按 SQL 语义读写内存账本与权威记录（不伪造调用者自报值）。 */
function makeDb(state: TestState) {
  const rowsOf = (sql: string, params: readonly unknown[]): Record<string, unknown>[] => {
    const storeRows = receiptStoreSelect(sql, params, state);
    if (storeRows !== undefined) return storeRows;
    if (sql.includes('INSERT INTO delivery_consumer_grants')) return [];
    if (sql.includes('FROM delivery_consumer_grants')) {
      if (sql.includes('WHERE grant_id=?')) {
        return state.grants.filter((row) => row.grant_id === params[0]);
      }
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
    if (sql.includes('FROM projects WHERE project_id=?')) {
      return state.projects.filter((row) => row.project_id === params[0]);
    }
    if (sql.includes('FROM runs WHERE run_id=?')) {
      const run = state.runs[String(params[0])];
      return run === undefined ? [] : [{ body: JSON.stringify(run) }];
    }
    if (sql.includes('FROM works WHERE work_id=?')) {
      const work = state.works[String(params[0])];
      return work === undefined ? [] : [{ body: JSON.stringify(work) }];
    }
    if (sql.includes('FROM review_attempts WHERE tenant_id=?')) {
      const [tenantId, projectId, artifactId] = params;
      const attempt = state.attempt;
      return attempt.tenant_id === tenantId && attempt.project_id === projectId && attempt.artifact_id === artifactId
        && attempt.superseded_by_attempt_id === null
        ? [{ attempt_id: attempt.attempt_id }]
        : [];
    }
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) return params[0] === ATTEMPT ? [state.attempt] : [];
    if (sql.includes('FROM formation_step_attempts WHERE run_id=?')) return params[0] === RUN ? state.bindings : [];
    if (sql.includes('FROM formations WHERE formation_id=?')) return params[0] === FORMATION ? [state.formation] : [];
    if (sql.includes('FROM formation_steps WHERE formation_id=?')) return params[0] === FORMATION ? [state.step] : [];
    if (sql.includes('FROM tenant_directory WHERE tenant_id=?')) return params[0] === ORG ? [state.tenant] : [];
    if (sql.includes('SELECT revision, state, snapshot_digest, valid_until, created_at FROM delivery_eligibility')) {
      const [attemptId, tenantId, projectId, artifactId, revision] = params;
      return state.eligibility
        .filter((row) => row.review_attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId
          && (revision === undefined || Number(row.revision) === Number(revision)))
        .sort((a, b) => Number(b.revision) - Number(a.revision)
          || String(b.created_at).localeCompare(String(a.created_at)));
    }
    if (sql.includes('FROM delivery_eligibility WHERE review_attempt_id=?')) {
      const [attemptId, tenantId, projectId, artifactId] = params;
      return state.eligibility.filter((row) => row.review_attempt_id === attemptId && row.tenant_id === tenantId
        && row.project_id === projectId && row.artifact_id === artifactId)
        .map((row) => ({ state: row.state, snapshot_digest: row.snapshot_digest, valid_until: row.valid_until }));
    }
    if (sql.includes('FROM delivery_eligibility WHERE tenant_id=?')) {
      const [tenantId, projectId, artifactId] = params;
      return state.eligibility.filter((row) => row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId)
        .map((row) => ({ state: row.state, snapshot_digest: row.snapshot_digest }));
    }
    if (sql.includes('SELECT receipt_id FROM delivery_final_receipts')) return [];
    if (sql.includes('FROM collaboration_revisions') && sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) {
      const [attemptId, tenantId, projectId, artifactId] = params;
      return state.revisions
        .filter((row) => row.attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId)
        .sort((a, b) => Number(b.revision) - Number(a.revision)
          || String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 1);
    }
    if (sql.includes('FROM collaboration_revisions') && sql.includes('SELECT revision, artifact_sha256')) {
      const [tenantId, projectId, artifactId, attemptId, sha] = params;
      return state.revisions.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.artifact_id === artifactId && row.attempt_id === attemptId && row.artifact_sha256 === sha
        && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
        .sort((a, b) => Number(b.revision) - Number(a.revision))
        .map((row) => ({ revision: row.revision, artifact_sha256: row.artifact_sha256, receipt_id: row.receipt_id }));
    }
    if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) {
      if (sql.includes('ORDER BY revision DESC LIMIT 1')) {
        const [attemptId, sha, tenantId, projectId, artifactId] = params;
        return state.revisions.filter((row) => row.attempt_id === attemptId && row.artifact_sha256 === sha
          && row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
          && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
          .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1)
          .map((row) => ({ receipt_id: row.receipt_id }));
      }
      const [tenantId, projectId, artifactId, revision, sha] = params;
      return state.revisions.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.artifact_id === artifactId && Number(row.revision) === Number(revision)
        && row.artifact_sha256 === sha).map((row) => ({ receipt_id: row.receipt_id }));
    }
    if (sql.includes('SELECT attempt_id FROM collaboration_revisions')) {
      const [attemptId, sha, tenantId, projectId, artifactId] = params;
      return state.revisions.filter((row) => row.attempt_id === attemptId && row.artifact_sha256 === sha
        && row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
        && (row.receipt_type === 'integrated' || row.receipt_type === 'revision')).map((row) => ({ attempt_id: row.attempt_id }));
    }
    if (sql.includes('FROM delivery_final_receipts')) {
      if (sql.includes("receipt_type='qc'")) {
        const shaIndex = sql.includes('artifact_id=? AND review_attempt_id=? AND artifact_sha256=?') ? 4 : 3;
        const sha = String(params[shaIndex] ?? SHA);
        const path = sha === SHA2 ? 'workspace/run-p1/revisions/2/final.json' : 'workspace/run-p1/revisions/1/final.json';
        return [{ artifact_sha256: sha, review_attempt_id: ATTEMPT, artifact_path: path }];
      }
      return [];
    }
    if (sql.includes('FROM delivery_revision_allocations')) return [{ maxrev: 0 }];
    return [];
  };

  let transactionDepth = 0;
  return {
    get transactionDepth() { return transactionDepth; },
    exec(): void {},
    close(): void {},
    prepare(sql: string) {
      const runRow = (params: readonly unknown[]): Record<string, unknown> | undefined => {
        const storeCmd = receiptStoreCommand(sql, params, state);
        if (storeCmd !== undefined) return storeCmd as Record<string, unknown> | undefined;
        if (sql.includes('INSERT INTO audit_events')) {
          if (state.failAudit === true) throw new Error('audit write failed');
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
          if (row !== undefined) {
            Object.assign(row, { state: 'REVOKED', revoked_by: revokedBy, revoked_at: revokedAt, revoke_reason: reason, updated_at: updatedAt });
          }
          return undefined;
        }
        if (sql.includes('FROM run_artifacts')) {
          const [runId, relativePath] = params;
          return state.artifacts.filter((row) => row.run_id === runId
            && (row.name === relativePath || row.sealed_path === relativePath))
            .map((row) => ({ digest: row.digest }))[0];
        }
        return rowsOf(sql, params)[0];
      };
      const allRows = (params: readonly unknown[]): Record<string, unknown>[] => {
        const storeRows = receiptStoreSelect(sql, params, state);
        if (storeRows !== undefined) return storeRows;
        if (sql.includes('FROM run_artifacts')) {
          const [runId, relativePath] = params;
          return state.artifacts.filter((row) => row.run_id === runId
            && (row.name === relativePath || row.sealed_path === relativePath)).map((row) => ({ digest: row.digest }));
        }
        return rowsOf(sql, params);
      };
      return {
        get: (...params: unknown[]) => runRow(params),
        all: (...params: unknown[]) => allRows(params),
        run: (...params: unknown[]) => { runRow(params); return { changes: 1 }; },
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

const scopeOf = () => ({ orgId: ORG, regionId: 'CN', projectId: PROJECT, sceneId: 'S1', formationVersion: '1' });
const grantBody = (patch: Record<string, unknown> = {}) => ({
  projectId: PROJECT,
  artifactId: ARTIFACT,
  revision: 1,
  artifactSha256: SHA,
  consumerRunId: 'run-c1',
  purpose: 'scoring',
  expiresAt: FUTURE,
  idempotencyKey: 'grant-key-1',
  ...patch,
});
const issueBody = (patch: Record<string, unknown> = {}) => ({
  scope: { projectId: PROJECT, sceneId: 'S1', formationVersion: '1' },
  artifactId: ARTIFACT,
  producerRunId: RUN,
  formationId: FORMATION,
  reviewAttemptId: ATTEMPT,
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'sub-1',
  artifact: { path: 'out/final.json', sha256: SHA, sizeBytes: 3, mediaType: 'application/json' },
  digests: { guidance: DIGEST_G, knowledgeManifest: DIGEST_K, input: DIGEST_I },
  eligibility: { frozenAt: NOW, snapshotDigest: SNAP },
  consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  producer: { roleId: 'clinical.dm-programmer', modelId: 'm-1' },
  ...patch,
});

async function fixture(state: TestState, authenticate: () => Principal = () => principal) {
  const backend = makeDb(state);
  const { store } = await createMockPgPlatformStore(backend);
  const policy = new LocalOperatorPolicy({ allowedProjects: [PROJECT] });
  const service = Object.assign(Object.create(PlatformControlService.prototype), { policy, store }) as unknown as InstanceType<typeof PlatformControlService>;
  const server = createWorkbenchServer({ service, authenticate });
  return { server, backend };
}

async function withServer<T>(state: TestState, fn: (port: number) => Promise<T>, authenticate?: () => Principal): Promise<T> {
  const fx = await fixture(state, authenticate);
  fx.server.listen(0, '127.0.0.1');
  await once(fx.server, 'listening');
  try {
    const address = fx.server.address();
    assert.ok(address && typeof address !== 'string');
    return await fn(address.port);
  } finally {
    fx.server.close();
  }
}

async function postJson(port: number, path: string, body: object): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as any, text };
}
async function getJson(port: number, path: string): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as any, text };
}

const CONSUME = (consumerRunId: string) =>
  `/api/delivery/final-receipts/consume?purpose=scoring&tenantId=${ORG}&projectId=${PROJECT}&artifactId=${ARTIFACT}&consumerRunId=${consumerRunId}`;
const GRANTS = '/api/delivery/consumer-grants';

test('CG-01 生产默认来源全链：签发授权→签发回执→消费→幂等重放→撤回→消费拒绝（独立审计）', async () => {
  const state = baseState();
  await withServer(state, async (port) => {
    const granted = await postJson(port, GRANTS, grantBody());
    assert.equal(granted.status, 201, granted.text);
    assert.equal(granted.json.replayed, false);
    assert.equal(granted.json.grant.state, 'ACTIVE');
    assert.equal(granted.json.grant.authorizedBy, 'operator1');
    assert.equal(granted.json.grant.tenantId, ORG);
    const grantId = String(granted.json.grant.grantId);
    assert.ok(grantId.startsWith('cgr-'));
    assert.equal(state.audits.length, 1);
    assert.equal(state.audits[0].action, 'DELIVERY_CONSUMER_GRANT_ISSUED');
    assert.equal(state.audits[0].actor, 'operator1');

    // 幂等重放：同键同内容返回原授权，不新增行/审计。
    const replay = await postJson(port, GRANTS, grantBody());
    assert.equal(replay.status, 201, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.grant.grantId, grantId);
    assert.equal(state.grants.length, 1);
    assert.equal(state.audits.length, 1);

    // 默认来源（service.finalReceiptSources）签发回执：授权账本现行行支撑 authorized=true。
    const issued = await postJson(port, '/api/delivery/final-receipts', issueBody());
    assert.equal(issued.status, 201, issued.text);
    assert.equal(issued.json.revision, 1);

    // 消费：精确 reviewer/consumer/purpose/revision/sha 现行授权通过。
    const consumed = await getJson(port, CONSUME('run-c1'));
    assert.equal(consumed.status, 200, consumed.text);
    assert.equal(consumed.json.verdict.authorized, true);
    assert.deepEqual(consumed.json.verifiedArtifact, { artifactId: ARTIFACT, revision: 1, sha256: SHA });

    // 错误 consumer：无现行授权，不返回回执。
    const wrongConsumer = await getJson(port, CONSUME('run-c2'));
    assert.equal(wrongConsumer.status, 200, wrongConsumer.text);
    assert.equal(wrongConsumer.json.verdict.authorized, false);
    assert.equal(wrongConsumer.json.receipt, undefined);

    // 独立撤回。
    const revoked = await postJson(port, `${GRANTS}/${grantId}/revoke`, { reason: 'review-withdrawn' });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.json.grant.state, 'REVOKED');
    assert.equal(revoked.json.grant.revokedBy, 'operator1');
    assert.equal(state.audits.length, 2);
    assert.equal(state.audits[1].action, 'DELIVERY_CONSUMER_GRANT_REVOKED');
    // 撤回重放幂等。
    const revokeReplay = await postJson(port, `${GRANTS}/${grantId}/revoke`, { reason: 'review-withdrawn' });
    assert.equal(revokeReplay.status, 200, revokeReplay.text);
    assert.equal(revokeReplay.json.replayed, true);
    assert.equal(state.audits.length, 2);

    // 撤回后同幂等键重放不得重新产生授权。
    const replayAfterRevoke = await postJson(port, GRANTS, grantBody());
    assert.ok(replayAfterRevoke.status >= 400, replayAfterRevoke.text);
    // 撤回后消费拒绝（不返回回执）。
    const afterRevoke = await getJson(port, CONSUME('run-c1'));
    assert.equal(afterRevoke.status, 200, afterRevoke.text);
    assert.equal(afterRevoke.json.verdict.authorized, false);
    assert.equal(afterRevoke.json.receipt, undefined);

    const read = await getJson(port, `${GRANTS}/${grantId}`);
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.grant.state, 'REVOKED');
  });
});

test('CG-02 反例：模型/跨租户/跨项目/过期/版本/用途/错误 consumer/缺审计/唯一冲突均拒', async () => {
  // 模型主体不得签发或撤回授权。
  await withServer(baseState(), async (port) => {
    const denied = await postJson(port, GRANTS, grantBody());
    assert.ok(denied.status >= 400, denied.text);
  }, () => modelPrincipal);

  // 跨租户不得读/撤回本租户授权。
  const crossState = baseState();
  let crossGrantId = '';
  await withServer(crossState, async (port) => {
    const granted = await postJson(port, GRANTS, grantBody());
    assert.equal(granted.status, 201, granted.text);
    crossGrantId = String(granted.json.grant.grantId);
  });
  await withServer(crossState, async (port) => {
    const crossRead = await getJson(port, `${GRANTS}/${crossGrantId}`);
    assert.ok(crossRead.status >= 400, crossRead.text);
    const crossRevoke = await postJson(port, `${GRANTS}/${crossGrantId}/revoke`, { reason: 'x' });
    assert.ok(crossRevoke.status >= 400, crossRevoke.text);
  }, () => otherTenant);

  const state = baseState();
  await withServer(state, async (port) => {
    const ok = await postJson(port, GRANTS, grantBody());
    assert.equal(ok.status, 201, ok.text);
    // 同幂等键不同内容拒绝（不得静默返回原授权覆盖新请求）。
    const conflict = await postJson(port, GRANTS, grantBody({ expiresAt: '2098-01-01T00:00:00.000Z' }));
    assert.ok(conflict.status >= 400, conflict.text);
    // 过期时间在过去、版本不存在、占位 consumer、非法用途、越权项目、跨项目 run 均拒。
    for (const bad of [
      grantBody({ idempotencyKey: 'k-past', expiresAt: '2000-01-01T00:00:00.000Z' }),
      grantBody({ idempotencyKey: 'k-rev', revision: 2 }),
      grantBody({ idempotencyKey: 'k-placeholder', consumerRunId: 'scoring' }),
      grantBody({ idempotencyKey: 'k-purpose', purpose: 'review' }),
      grantBody({ idempotencyKey: 'k-project', projectId: 'P2' }),
      grantBody({ idempotencyKey: 'k-run', consumerRunId: 'run-p2' }),
    ]) {
      const rejected = await postJson(port, GRANTS, bad);
      assert.ok(rejected.status >= 400, `${JSON.stringify(bad)} -> ${rejected.status} ${rejected.text}`);
    }
    // 过期动态失效：原授权过期后不得宣称 authorized=true（签发/消费均拒）。
    state.grants[0] = { ...state.grants[0], expires_at: '2000-01-01T00:00:00.000Z' };
    const issueExpired = await postJson(port, '/api/delivery/final-receipts', issueBody());
    assert.ok(issueExpired.status >= 400, issueExpired.text);
  });

  // 账本读取按注入 now 判过期：过期后 consumerAuthorizationOf 返回 null。
  const expiredState = baseState();
  expiredState.grants.push({
    grant_id: 'cgr-expired', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, revision: 1,
    artifact_sha256: SHA, consumer_run_id: 'run-c1', purpose: 'scoring', state: 'ACTIVE',
    idempotency_key: 'k-expired', authorized_by: 'operator1', authorized_at: NOW, expires_at: FUTURE,
    revoked_by: null, revoked_at: null, revoke_reason: null, created_at: NOW, updated_at: NOW,
  });
  const db = makeDb(expiredState) as never;
  const live = createServerFinalReceiptSources(db, { now: () => NOW });
  assert.ok(live.consumerAuthorizationOf?.({ consumerRunId: 'run-c1', purpose: 'scoring', tenantId: ORG, projectId: PROJECT }));
  const expired = createServerFinalReceiptSources(db, { now: () => '2100-01-01T00:00:00.000Z' });
  assert.equal(expired.consumerAuthorizationOf?.({ consumerRunId: 'run-c1', purpose: 'scoring', tenantId: ORG, projectId: PROJECT }), null);

  // 审计失败原子回滚：授权插入与审计同事务，审计抛错则不留授权行；撤回复原。
  const failState = baseState();
  failState.failAudit = true;
  const failDb = makeDb(failState) as never;
  const failService = createConsumerGrantService({
    db: failDb, authorize: () => undefined, now: () => NOW, uuid: () => 'g-audit-fail',
  });
  assert.throws(() => failService.grant(principal, grantBody({ idempotencyKey: 'k-audit-fail' })));
  assert.equal(failState.grants.length, 0);
  assert.equal(failState.audits.length, 0);
  failState.failAudit = false;
  const issuedAudit = failService.grant(principal, grantBody({ idempotencyKey: 'k-audit-ok' }));
  assert.equal(issuedAudit.replayed, false);
  assert.equal(failState.grants.length, 1);
  assert.equal(failState.audits.length, 1);
  failState.failAudit = true;
  assert.throws(() => failService.revoke(principal, issuedAudit.grant.grantId, { reason: 'audit-down' }));
  assert.equal(failState.grants[0].state, 'ACTIVE');
  assert.equal(failState.audits.length, 1);

  // 唯一索引/并发冲突原语：重复幂等键插入抛稳定冲突码（由服务重读判定重放/冲突）。
  const dupState = baseState();
  const dupDb = makeDb(dupState) as never;
  const service = createConsumerGrantService({
    db: dupDb,
    authorize: () => undefined,
    now: () => NOW,
    uuid: () => 'g1',
  });
  service.grant(principal, grantBody({ idempotencyKey: 'k-dup' }));
  assert.throws(() => consumerGrantInsert(dupDb, {
    grantId: 'cgr-duplicate', tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT, revision: 1,
    artifactSha256: SHA, consumerRunId: 'run-c1', purpose: 'scoring', state: 'ACTIVE', idempotencyKey: 'k-dup',
    authorizedBy: 'operator1', authorizedAt: NOW, expiresAt: FUTURE, revokedBy: null, revokedAt: null,
    revokeReason: null, createdAt: NOW, updatedAt: NOW,
  }), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'FINAL_RECEIPT_CONFLICT');
    return true;
  });
});

test('CG-03 精确版本绑定：授权绑定真实审定 revision/sha（QC 流水另计），错版签发/消费不接受', async () => {
  const state = baseState();
  state.revisions.push(revisionRow({
    revision: 2, receipt_id: 'rev-2', artifact_sha256: SHA2, idempotency_key: 'cr:rev:2',
    artifact_path: 'workspace/run-p1/revisions/2/final.json',
  }));
  // QC 流水持新版本号 3，但明确批准目标仍是审定 R=2/SHA2（targetReceiptId=rev-2）。
  state.revisions.push(qcRevisionRow({ revision: 3, targetRevision: 2, sha: SHA2, receiptId: 'qc-rev-2' }));
  await withServer(state, async (port) => {
    const granted = await postJson(port, GRANTS, grantBody({
      revision: 2, artifactSha256: SHA2, idempotencyKey: 'grant-rev2',
    }));
    assert.equal(granted.status, 201, granted.text);
    // 授权绑定审定 revision=2/SHA2；申请签发旧版 SHA 时最新 QC 结论指向新目标，旧批不得借旧批准放行。
    const issued = await postJson(port, '/api/delivery/final-receipts', issueBody());
    assert.ok(issued.status >= 400, issued.text);
  });
});

test('CG-04 独立 grant 核实前不得宣称 authorized=true：无 grant 签发拒绝', async () => {
  const state = baseState();
  await withServer(state, async (port) => {
    const issued = await postJson(port, '/api/delivery/final-receipts', issueBody());
    assert.ok(issued.status >= 400, issued.text);
    assert.match(issued.text, /consumer-grant/);
  });
});
