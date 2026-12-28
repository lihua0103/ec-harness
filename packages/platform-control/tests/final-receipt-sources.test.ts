/** REV-DSH r4-AP2 FinalReceipt 生产构造链（非 PG）：service.finalReceiptSources() 默认接线、
 *  服务端冻结计划/运行记录来源链、同 run 两回执区分（QC 封存 vs 正式回执/歧义）、
 *  错误 consumer / 跨项目 / 缺授权 / 资格撤回拒。合成数据，无真实业务数据。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import type { Principal } from '../src/policy.js';
import { installFinalReceiptPgMock, createMockPgPlatformStore } from './final-receipt-pg-fixture.js';
import { receiptStoreSelect, receiptStoreCommand, receiptAux } from './final-receipt-memory-sql.js';
import type { FinalReceiptIssueRequest } from '../src/delivery/final-receipt-service.js';
import type { ConsumerAuthorization } from '../src/delivery/provenance-check.js';

// EL03B5：生产签发入口只认真实 PgPlatformStore 绑定的受控写入器（同连接事务围栏）。
// 受控连接桩必须先于任何 src 模块加载注册，故 src 模块一律在此之后动态导入。
await installFinalReceiptPgMock();
const { PlatformError } = await import('../src/registry.js');
const { LocalOperatorPolicy } = await import('../src/policy.js');
const { PlatformControlService } = await import('../src/service.js');
const { createWorkbenchServer } = await import('../src/http.js');
const { createServerFinalReceiptSources } = await import('../src/delivery/final-receipt-sources.js');
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
const {
  currentSnapshotDigestOf,
  qcSealOf,
  resolveRunFinalReceiptIdentity,
} = await import('../src/delivery/final-receipt-production.js');

process.env.DELIVERY_FINAL_RECEIPT_V1 = '1';

const ORG = 'ORG1';
const PROJECT = 'P1';
const ARTIFACT = 'art-1';
const SHA = 'a'.repeat(64);
const SNAP = 'b'.repeat(64);
const DIGEST_G = 'c'.repeat(64);
const DIGEST_K = 'd'.repeat(64);
const DIGEST_I = 'e'.repeat(64);
const RUN = 'run-p1';
const ATTEMPT = 'attempt-1';
const FORMATION = 'formation-a';
const WORK = 'work-1';
const NOW = '2026-12-22T00:00:00.000Z';
const principal: Principal = { actorId: 'operator1', kind: 'operator', orgId: ORG, region: 'CN' };

interface FakeState {
  run: Record<string, unknown> | null;
  work: Record<string, unknown> | null;
  attempt: Record<string, unknown> | null;
  bindings: Array<Record<string, unknown>>;
  formation: Record<string, unknown> | null;
  step: Record<string, unknown> | null;
  tenant: Record<string, unknown> | null;
  receipts: Array<Record<string, unknown>>;
  eligibility: Array<Record<string, unknown>>;
  revisions: Array<Record<string, unknown>>;
  artifacts: Array<Record<string, unknown>>;
}

const baseState = (): FakeState => ({
  run: {
    runId: RUN,
    workId: WORK,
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
      snapshotDigest: SNAP, total: 1, pluginId: 'p1', projectId: PROJECT, orgId: ORG, region: 'CN', scenario: 'S1', boundAt: NOW,
    },
    snapshot: {
      runId: RUN, state: 'SUCCEEDED', revision: 1, cancelRequested: false, fencingToken: 0,
      barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
    },
    createdAt: NOW,
    updatedAt: NOW,
  },
  work: { workId: WORK, projectId: PROJECT, appId: 'app-1', appVersion: '1', title: 't', createdBy: 'op', state: 'ACTIVE', createdAt: NOW, updatedAt: NOW },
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
  receipts: [
    {
      tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, producer_run_id: RUN, review_attempt_id: ATTEMPT,
      receipt_type: 'qc', state: 'ACTIVE', artifact_sha256: SHA, revision: 2, artifact_path: 'out/final.json',
    },
    {
      tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, producer_run_id: RUN, review_attempt_id: ATTEMPT,
      receipt_type: 'final', state: 'ACTIVE', artifact_sha256: SHA, revision: 1,
    },
  ],
  eligibility: [
    // K5 写入契约：资格只在 createAttempt/接管留痕；本夹具尚无历史修订，冻结行 revision=nextRevision=1，
    // 与审定已物化版本 R=1 同一真实行（不按事件/不按 R 造额外资格行）。
    {
      eligibility_id: `plan-1:${ATTEMPT}:1:frozen`, tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT,
      revision: 1, review_attempt_id: ATTEMPT, state: 'ELIGIBLE', frozen_at: NOW, snapshot_digest: SNAP,
      valid_until: null, created_at: NOW,
    },
  ],
  revisions: [
    // K3/K5 真实协作行：已物化审定 R=1（权威回执 rev-rcpt-1）+ QC 流水 R+1=2 明确批准目标 R=1/SHA。
    {
      plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, revision: 1,
      idempotency_key: 'cr:rev:1', receipt_id: 'rev-rcpt-1', receipt_type: 'revision', stage: 'MATERIALIZED',
      attempt_id: ATTEMPT, artifact_path: 'out/final.json', artifact_sha256: SHA, parent_receipt_id: null,
      fence_token: 'fence-1', payload: '{}', created_at: NOW,
    },
    {
      plan_id: 'plan-1', tenant_id: ORG, project_id: PROJECT, artifact_id: ARTIFACT, revision: 2,
      idempotency_key: 'cr:qc:2', receipt_id: 'qc-rev-2', receipt_type: 'qc', stage: 'APPROVED',
      attempt_id: ATTEMPT, artifact_path: 'out/final.json', artifact_sha256: SHA, parent_receipt_id: 'rev-rcpt-1',
      fence_token: 'fence-1', created_at: NOW,
      payload: JSON.stringify({
        qcVerdict: {
          schemaVersion: 'collaboration-qc-verdict/v1', decisionId: 'dec-1', decision: 'approve', verdict: 'APPROVED',
          targetRevision: 1, targetSha256: SHA, targetReceiptId: 'rev-rcpt-1', receiptId: 'qc-rev-2',
          reportDigest: 'f'.repeat(64), reviewAttemptId: ATTEMPT, planId: 'plan-1',
          actorId: 'qc-1', roleId: 'dm-qc', decidedAt: NOW,
        },
      }),
    },
  ],
  artifacts: [{ run_id: RUN, name: 'out/final.json', sealed_path: 'out/final.json', digest: SHA }],
});

/** 非 PG 假库：只按 SQL 语义返回冻结记录（不同库表、不伪造请求自报值）。 */
function makeDb(state: FakeState) {
  const rowsOf = (sql: string, params: readonly unknown[]): Record<string, unknown>[] | undefined => {
    const storeRows = receiptStoreSelect(sql, params, state);
    if (storeRows !== undefined) return storeRows;
    if (sql.includes('FROM runs WHERE run_id=?')) {
      return state.run === null || state.run.runId !== params[0] ? [] : [{ body: JSON.stringify(state.run) }];
    }
    if (sql.includes('FROM works WHERE work_id=?')) {
      return state.work === null || state.work.workId !== params[0] ? [] : [{ body: JSON.stringify(state.work) }];
    }
    if (sql.includes('FROM review_attempts WHERE tenant_id=?')) {
      const [tenantId, projectId, artifactId] = params;
      const a = state.attempt;
      return a !== null && a.tenant_id === tenantId && a.project_id === projectId && a.artifact_id === artifactId
        && a.superseded_by_attempt_id === null ? [{ attempt_id: a.attempt_id }] : [];
    }
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) {
      if (state.attempt === null || params[0] !== ATTEMPT) return [];
      if (sql.includes('AND tenant_id=?')) {
        const [, tenantId, projectId, artifactId] = params;
        return state.attempt.tenant_id === tenantId && state.attempt.project_id === projectId
          && state.attempt.artifact_id === artifactId ? [state.attempt] : [];
      }
      return [state.attempt];
    }
    if (sql.includes('FROM formation_step_attempts WHERE run_id=?')) return params[0] === RUN ? state.bindings : [];
    if (sql.includes('FROM formations WHERE formation_id=?')) {
      return state.formation === null || params[0] !== FORMATION ? [] : [state.formation];
    }
    if (sql.includes('FROM formation_steps WHERE formation_id=?')) {
      return state.step === null || params[0] !== FORMATION || params[1] !== 'lead' ? [] : [state.step];
    }
    if (sql.includes('FROM tenant_directory WHERE tenant_id=?')) {
      return state.tenant === null || params[0] !== ORG ? [] : [state.tenant];
    }
    if (sql.includes('SELECT revision, state, snapshot_digest, valid_until, created_at FROM delivery_eligibility')) {
      const [attemptId, tenantId, projectId, artifactId, revision] = params;
      return state.eligibility
        .filter((row) => row.review_attempt_id === attemptId && row.tenant_id === tenantId
          && row.project_id === projectId && row.artifact_id === artifactId
          && (revision === undefined || Number(row.revision) === Number(revision)))
        .sort((a, b) => Number(b.revision) - Number(a.revision)
          || String(b.created_at).localeCompare(String(a.created_at)));
    }
    if (sql.includes('FROM delivery_final_receipts')) {
      if (sql.includes('SELECT DISTINCT tenant_id, project_id, artifact_id')) {
        const [runId] = params;
        return state.receipts.filter((row) => row.receipt_type === 'final' && row.state === 'ACTIVE' && row.producer_run_id === runId);
      }
      return [];
    }
    if (sql.includes('FROM collaboration_revisions')) {
      if (sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) {
        const [attemptId, tenantId, projectId, artifactId] = params;
        return state.revisions
          .filter((row) => row.attempt_id === attemptId && row.tenant_id === tenantId
            && row.project_id === projectId && row.artifact_id === artifactId)
          .sort((a, b) => Number(b.revision) - Number(a.revision)
            || String(b.created_at).localeCompare(String(a.created_at))).slice(0, 1);
      }
      if (sql.includes('SELECT revision, artifact_sha256, receipt_id')) {
        const [tenantId, projectId, artifactId, attemptId, sha] = params;
        return state.revisions.filter((row) => row.attempt_id === attemptId && row.artifact_sha256 === sha
          && row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
          && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
          .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1);
      }
      if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) {
        const [attemptId, sha, tenantId, projectId, artifactId] = params;
        return state.revisions.filter((row) => row.attempt_id === attemptId && row.artifact_sha256 === sha
          && row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId
          && (row.receipt_type === 'integrated' || row.receipt_type === 'revision'))
          .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1)
          .map((row) => ({ receipt_id: row.receipt_id }));
      }
      return [];
    }
    if (sql.includes('FROM delivery_revision_allocations')) return [{ maxrev: 0 }];
    return [];
  };

  const shape = (sql: string, rows: Record<string, unknown>[]): Record<string, unknown>[] => {
    if (sql.includes('FROM delivery_final_receipts') && sql.includes('SELECT DISTINCT tenant_id, project_id, artifact_id')) {
      return rows.map((row) => ({ tenant_id: row.tenant_id, project_id: row.project_id, artifact_id: row.artifact_id }));
    }
    if (sql.includes('FROM run_artifacts')) return rows.map((row) => ({ digest: row.digest }));
    return rows;
  };

  const getRow = (sql: string, params: readonly unknown[]): Record<string, unknown> | undefined => {
    if (sql.includes('FROM run_artifacts')) {
      const [runId, relativePath] = params;
      const hit = state.artifacts.filter((row) => row.run_id === runId
        && (row.name === relativePath || row.sealed_path === relativePath));
      return shape(sql, hit)[0];
    }
    return shape(sql, rowsOf(sql, params) ?? [])[0];
  };
  const allRows = (sql: string, params: readonly unknown[]): Record<string, unknown>[] => {
    if (sql.includes('FROM run_artifacts')) {
      const [runId, relativePath] = params;
      return shape(sql, state.artifacts.filter((row) => row.run_id === runId
        && (row.name === relativePath || row.sealed_path === relativePath)));
    }
    return shape(sql, rowsOf(sql, params) ?? []);
  };
  const runRow = (sql: string, params: readonly unknown[]): unknown => {
    const cmd = receiptStoreCommand(sql, params, state);
    if (cmd !== undefined) return cmd;
    if (sql.includes('INSERT INTO audit_events')) {
      const [actor, action, target, details, createdAt, correlationId] = params;
      const audits = ((state as { audits?: unknown[] }).audits ??= []);
      audits.push({ actor: String(actor), action: String(action), target: String(target), details: { raw: String(details), createdAt, correlationId } });
      return { changes: 1, rowCount: 1 };
    }
    return { changes: 1, rowCount: 1 };
  };
  let transactionDepth = 0;
  return {
    get transactionDepth() { return transactionDepth; },
    exec(): void {},
    close(): void {},
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => getRow(sql, params),
        all: (...params: unknown[]) => allRows(sql, params),
        run: (...params: unknown[]) => runRow(sql, params),
      };
    },
    transaction<T>(action: () => T): T {
      if (transactionDepth > 0) return action();
      const receiptsSnapshot = state.receipts.map((row) => ({ ...row }));
      const aux = receiptAux(state);
      const allocationsSnapshot = aux.allocations.map((row) => ({ ...row }));
      transactionDepth += 1;
      try {
        return action();
      } catch (error) {
        state.receipts.splice(0, state.receipts.length, ...receiptsSnapshot);
        aux.allocations.splice(0, aux.allocations.length, ...allocationsSnapshot);
        throw error;
      } finally {
        transactionDepth -= 1;
      }
    },
  };
}

const scopeOf = () => ({ orgId: ORG, regionId: 'CN', projectId: PROJECT, sceneId: 'S1', formationVersion: '1' });

const requestOf = (patch: Partial<FinalReceiptIssueRequest> = {}): FinalReceiptIssueRequest => ({
  scope: scopeOf(),
  tenantId: ORG,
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
  consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
  producer: { roleId: 'clinical.dm-programmer', modelId: 'm-1' },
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
  consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
  producer: { roleId: 'clinical.dm-programmer', modelId: 'm-1' },
  ...patch,
});

const throwsCode = (code: string, detail?: string) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal(error.code, code);
  if (detail !== undefined) {
    const text = `${error.message ?? ''} ${(error as { detail?: unknown }).detail ?? ''}`;
    assert.ok(text.includes(detail), `expected detail ${detail} in ${text}`);
  }
  return true;
};

async function productionSystemWith(state: FakeState, sources?: ReturnType<typeof createServerFinalReceiptSources>) {
  const backend = makeDb(state);
  const { store, db } = await createMockPgPlatformStore(backend);
  return createFinalReceiptProductionSystem({
    store: store as never,
    db: db as never,
    ...(sources !== undefined ? { sources } : {}),
    now: () => NOW,
  });
}

async function serverOf(state: FakeState, injected?: Record<string, unknown>) {
  const backend = makeDb(state);
  const { store } = await createMockPgPlatformStore(backend);
  const policy = new LocalOperatorPolicy({ allowedProjects: [PROJECT] });
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    policy,
    store,
    ...(injected ?? {}),
  }) as unknown as InstanceType<typeof PlatformControlService>;
  return createWorkbenchServer({ service, authenticate: () => principal });
}

async function withServer<T>(state: FakeState, fn: (port: number) => Promise<T>, injected?: Record<string, unknown>): Promise<T> {
  const server = await serverOf(state, injected);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return await fn(address.port);
  } finally {
    server.close();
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

test('AP2-01 默认来源：service.finalReceiptSources() 从服务端冻结记录解析来源链，缺证/伪造/歧义拒', () => {
  const state = baseState();
  const sources = createServerFinalReceiptSources(makeDb(state) as never);
  const provenance = sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT });
  assert.deepEqual(provenance, {
    producerRunId: RUN,
    formationId: FORMATION,
    reviewAttemptId: ATTEMPT,
    snapshotDigest: SNAP,
    scope: scopeOf(),
    tenantId: ORG,
    roleId: 'clinical.dm-programmer',
    artifactId: ARTIFACT,
  });
  // 占位 runId / 缺 attempt / 旧 attempt 被替代 / 缺/歧义 run→formation 绑定 / 缺快照 / 跨租户 一律 null。
  assert.equal(sources.provenanceOf?.({ runId: 'scoring', reviewAttemptId: ATTEMPT }), null);
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: 'attempt-missing' }), null);
  assert.equal(sources.provenanceOf?.({ runId: 'run-missing', reviewAttemptId: ATTEMPT }), null);
  state.attempt = { ...state.attempt, superseded_by_attempt_id: 'attempt-2' };
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT }), null);
  state.attempt = { ...state.attempt, superseded_by_attempt_id: null };
  state.bindings = [];
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT }), null);
  state.bindings = [{ formation_id: FORMATION, step_id: 'lead' }, { formation_id: 'formation-b', step_id: 'lead' }];
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT }), null);
  state.bindings = [{ formation_id: FORMATION, step_id: 'lead' }];
  state.run = { ...state.run, knowledge: { ...(state.run?.knowledge as object), orgId: 'ORG2' } };
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT }), null);
  state.run = { ...state.run, knowledge: { ...(state.run?.knowledge as object), orgId: ORG, snapshotDigest: '' } };
  assert.equal(sources.provenanceOf?.({ runId: RUN, reviewAttemptId: ATTEMPT }), null);
  // 消费授权数据生产者缺失：默认一律 null（不自报、不自授、不按项目猜测）。
  assert.equal(sources.consumerAuthorizationOf?.({ consumerRunId: 'run-c1', purpose: 'scoring', tenantId: ORG, projectId: PROJECT }), null);
});

test('AP2-02 生产构造链非 PG 默认接线正例：/api/delivery/final-receipts 签发 + consume 前缀对上', async () => {
  const state = baseState();
  await withServer(state, async (port) => {
    const issue = await postJson(port, '/api/delivery/final-receipts', issueBody());
    assert.equal(issue.status, 201, issue.text);
    assert.equal(issue.json.revision, 1);
    const consume = await getJson(port, `/api/delivery/final-receipts/consume?purpose=scoring&runId=${RUN}`);
    assert.equal(consume.status, 400, consume.text);
    assert.match(consume.text, /consumerRunId:required/);
  });
});

test('AP2-03 同 run 两回执：QC 封存与正式回执区分；两个 final 回执歧义拒；正式回执不得冒充 QC', async () => {
  const state = baseState();
  const db = makeDb(state) as never;
  // 同 run 的 qc + final 两行：身份只按 final 解析，不因 QC 行歧义。
  assert.deepEqual(resolveRunFinalReceiptIdentity(db, RUN), { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT });
  const { service } = await productionSystemWith(state, createServerFinalReceiptSources(db));
  const issued = service.issueFinalReceipt(requestOf());
  assert.deepEqual(qcSealOf(db, issued.receipt), { artifactId: ARTIFACT, revision: 1, sha256: SHA });
  // 同 run 两个 final 回执（不同 artifact）→ 身份歧义拒绝。
  state.receipts.push({
    tenant_id: ORG, project_id: PROJECT, artifact_id: 'art-2', producer_run_id: RUN, review_attempt_id: ATTEMPT,
    receipt_type: 'final', state: 'ACTIVE', artifact_sha256: SHA, revision: 2,
  });
  assert.throws(() => resolveRunFinalReceiptIdentity(db, RUN), throwsCode('FINAL_RECEIPT_CONFLICT'));
  // 无独立 QC 明确批准（真实来源 collaboration_revisions 的 qc 行缺失）：只剩协作修订/终稿行不得自证 QC → 拒签。
  state.revisions = state.revisions.filter((row) => row.receipt_type !== 'qc');
  state.receipts = state.receipts.filter((row) => !(row.review_attempt_id === ATTEMPT && row.receipt_type === 'qc'));
  const fresh = await productionSystemWith(state, createServerFinalReceiptSources(makeDb(state) as never));
  assert.throws(() => fresh.service.issueFinalReceipt(requestOf({ submissionId: 'sub-qc-missing' })), throwsCode('FINAL_RECEIPT_INVALID', 'qc:missing'));
});

test('AP2-04 授权与边界负例：缺授权/错误 consumer/跨项目拒；显式注入保留且动态撤权拒；资格撤回拒', async () => {
  const state = baseState();
  // 默认来源无授权上下文：授权上下文缺失时不得宣称 authorized=true（独立 grant 核实前拒签）。
  const defaults = await productionSystemWith(state, createServerFinalReceiptSources(makeDb(state) as never));
  assert.throws(() => defaults.service.issueFinalReceipt(requestOf({
    consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  })), throwsCode('FINAL_RECEIPT_INVALID', 'consumer-grant:missing'));
  // 跨项目/伪造范围（sceneId 与冻结队形不符）拒。
  assert.throws(() => defaults.service.issueFinalReceipt(requestOf({
    scope: { ...scopeOf(), sceneId: 'S-other' },
  })), throwsCode('FINAL_RECEIPT_INVALID', 'provenance.sceneId:mismatch'));
  // 跨租户请求（请求 tenant 与冻结尝试不同）拒。
  assert.throws(() => defaults.service.issueFinalReceipt(requestOf({ tenantId: 'ORG2' })),
    throwsCode('FINAL_RECEIPT_INVALID'));

  // 显式注入保留：按 consumerRunId/用途/范围核对的授权上下文通过，错误 consumer/跨项目/撤权拒。
  const grant: ConsumerAuthorization = {
    consumerRunId: 'run-c1', allowedConsumerRunIds: ['run-c1'], allowedPurposes: ['scoring'],
    authorized: true, allowedTenants: [ORG], allowedProjects: [PROJECT],
  };
  let currentGrant: ConsumerAuthorization | null = grant;
  const injected = {
    provenanceOf: createServerFinalReceiptSources(makeDb(state) as never).provenanceOf,
    consumerAuthorizationOf: () => currentGrant,
  };
  const explicit = await productionSystemWith(state, injected as never);
  assert.throws(() => explicit.service.issueFinalReceipt(requestOf({
    consumer: { consumerRunId: 'run-c2', purpose: 'scoring', authorized: true },
  })), throwsCode('FINAL_RECEIPT_INVALID', 'consumer-grant.consumerRunId:mismatch'));
  const issued = explicit.service.issueFinalReceipt(requestOf({
    submissionId: 'sub-granted',
    consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  }));
  assert.equal(issued.revision, 1);
  // 消费时错误 consumer 拒；撤权后同 consumer 也拒（动态复核）。
  assert.throws(() => explicit.service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: 'run-c2', currentSnapshotDigest: SNAP,
  }), throwsCode('FINAL_RECEIPT_INVALID'));
  currentGrant = null;
  assert.throws(() => explicit.service.consumeFinalReceipt({
    identity: { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT },
    purpose: 'scoring', consumerRunId: 'run-c1', currentSnapshotDigest: SNAP,
  }), throwsCode('FINAL_RECEIPT_INVALID', 'consumer.authorization:missing'));
  // 跨项目授予（allowedProjects 不含当前项目）拒。
  const cross = await productionSystemWith(state, {
    ...injected,
    consumerAuthorizationOf: () => ({ ...grant, allowedProjects: ['P2'] }),
  } as never);
  assert.throws(() => cross.service.issueFinalReceipt(requestOf({
    submissionId: 'sub-cross', consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  })), throwsCode('FINAL_RECEIPT_INVALID', 'consumer-grant:cross-project'));
  // 资格最新状态撤回：签发与消费均拒（当前快照摘要读取 fail-closed）。
  state.eligibility[0] = { ...state.eligibility[0], state: 'REVOKED' };
  assert.throws(() => defaults.service.issueFinalReceipt(requestOf({ submissionId: 'sub-revoked' })), throwsCode('ELIGIBILITY_FROZEN'));
  assert.throws(() => currentSnapshotDigestOf(makeDb(state) as never, { tenantId: ORG, projectId: PROJECT, artifactId: ARTIFACT }),
    throwsCode('ELIGIBILITY_FROZEN'));
});

test('AP2-05 HTTP 跨租户消费拒绝：scoring 由 run 解析的身份不属于鉴权租户即未授权且不返回回执', async () => {
  const state = baseState();
  state.receipts[1] = { ...state.receipts[1], tenant_id: 'ORG2' };
  state.attempt = { ...state.attempt, tenant_id: 'ORG2' };
  state.run = { ...state.run, knowledge: { ...(state.run?.knowledge as object), orgId: 'ORG2' } };
  await withServer(state, async (port) => {
    const consume = await getJson(port, `/api/delivery/final-receipts/consume?purpose=scoring&runId=${RUN}&consumerRunId=run-c1`);
    assert.equal(consume.status, 200, consume.text);
    assert.equal(consume.json.verdict.authorized, false);
    assert.equal(consume.json.receipt, undefined);
    assert.ok(String(consume.json.diagnosis).includes('tenant'));
  });
});
