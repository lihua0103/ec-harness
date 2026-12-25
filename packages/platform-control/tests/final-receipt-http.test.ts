/** REV-DSH r4-AP FinalReceipt v1 HTTP 集成（EL-03/04）：真实路由 /api/delivery/final-receipts*。
 *  覆盖：签发正例+幂等重放、谎报终态拒绝、缺独立 QC 封存拒绝、消费服务端受权（scoring 由
 *  受权 run 精确解析身份、学习显式身份）、verifiedArtifact 只来自独立 QC 封存、跨用途未授权
 *  拒绝、撤回后消费拒绝、撤回缺 reason 拒绝、run 歧义拒绝、自报租户拒绝、开关关闭不挂载。
 *  R6H4：改用真 PgPlatformStore + 底层纯内存 PgConnection（受控 writer、同连接事务、三写与撤回），
 *  旧 InMemory + 假 DB 仍被生产签发入口明确拒（独立反例）；合成数据，无真实业务数据。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import type { Principal } from '../src/policy.js';
import { HTTP_FINAL_RECEIPT_FIXTURE as FX, installFinalReceiptPgMock } from './final-receipt-pg-fixture.js';

// 受控连接桩必须在任何 src 模块（PgPlatformStore 等）加载前注册，故 src 模块一律在此之后动态导入。
const pgMock = await installFinalReceiptPgMock();
const { createWorkbenchServer } = await import('../src/http.js');
const { LocalOperatorPolicy } = await import('../src/policy.js');
const { PlatformControlService } = await import('../src/service.js');
const { InMemoryDeliveryFinalReceiptStore } = await import('../src/delivery/final-receipt-store.js');
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { PlatformError } = await import('../src/registry.js');
pgMock.assertNoRealPgConnectionLoads();

process.env.DELIVERY_FINAL_RECEIPT_V1 = '1';

const SHA = FX.sha;
const SNAP = FX.snap;
const DIGEST_G = 'c'.repeat(64);
const DIGEST_K = 'd'.repeat(64);
const DIGEST_I = 'e'.repeat(64);
const ORG = FX.org;
const principal: Principal = { actorId: 'operator1', kind: 'operator', orgId: ORG, region: 'CN' };
const otherTenantPrincipal: Principal = { actorId: 'operator2', kind: 'operator', orgId: 'ORG2', region: 'CN' };
const modelPrincipal = { actorId: 'model-agent', kind: 'model', orgId: ORG, region: 'CN' } as unknown as Principal;

interface FixtureOptions {
  runState?: string;
  qcSealed?: boolean;
  revisionChain?: boolean;
  /** runId → 消费身份解析行（>1 行即歧义）。 */
  identityRows?: Array<{ tenant_id: string; project_id: string; artifact_id: string }>;
  /** DEC1B 错误注入：链接行插入失败（验证签发整单回滚）。 */
  failLinkInsert?: boolean;
  /** 消费主体（决定授权租户）。 */
  authenticate?: () => Principal;
}

const issueBody = (patch: Record<string, unknown> = {}) => ({
  scope: { projectId: 'P1', sceneId: 'S1', formationVersion: 'v1' },
  artifactId: 'art-1',
  producerRunId: 'run-p1',
  formationId: 'formation-a',
  reviewAttemptId: 'attempt-1',
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'sub-1',
  artifact: { path: 'out/final.json', sha256: SHA, sizeBytes: 3, mediaType: 'application/json' },
  digests: { guidance: DIGEST_G, knowledgeManifest: DIGEST_K, input: DIGEST_I },
  eligibility: { frozenAt: '2026-12-22T00:00:00.000Z', snapshotDigest: SNAP },
  consumer: { consumerRunId: 'run-c1', purpose: 'scoring', authorized: true },
  producer: { roleId: 'clinical.dm', modelId: 'm-1' },
  ...patch,
});

function fixture(options: FixtureOptions = {}) {
  const authenticate = options.authenticate ?? (() => principal);
  const { store, db, state } = pgMock.createFixture({
    ...(options.runState !== undefined ? { runState: options.runState } : {}),
    ...(options.qcSealed !== undefined ? { qcSealed: options.qcSealed } : {}),
    ...(options.revisionChain !== undefined ? { revisionChain: options.revisionChain } : {}),
    ...(options.identityRows !== undefined ? { identityRows: options.identityRows } : {}),
    ...(options.failLinkInsert !== undefined ? { failLinkInsert: options.failLinkInsert } : {}),
  });
  const policy = new LocalOperatorPolicy({ allowedProjects: ['P1'] });
  const sources = {
    provenanceOf: (query: { runId: string; reviewAttemptId: string }) => ({
      producerRunId: query.runId,
      formationId: 'formation-a',
      reviewAttemptId: 'attempt-1',
      snapshotDigest: SNAP,
      scope: { orgId: authenticate().orgId, regionId: 'CN', projectId: 'P1', sceneId: 'S1', formationVersion: 'v1' },
      tenantId: authenticate().orgId,
      artifactId: 'art-1',
      roleId: 'clinical.dm',
    }),
    consumerAuthorizationOf: () => ({
      consumerRunId: 'run-c1',
      allowedConsumerRunIds: ['run-c1'],
      allowedPurposes: ['scoring', 'learning'] as const,
      authorized: true,
      allowedTenants: [authenticate().orgId] as const,
      allowedProjects: ['P1'] as const,
    }),
  };
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    policy,
    store,
    finalReceiptSources: sources,
  }) as unknown as InstanceType<typeof PlatformControlService>;
  const server = createWorkbenchServer({ service, authenticate });
  return { server, store, db, state };
}

async function withServer<T>(
  options: FixtureOptions,
  fn: (port: number, fx: ReturnType<typeof fixture>) => Promise<T>,
): Promise<T> {
  const fx = fixture(options);
  fx.server.listen(0, '127.0.0.1');
  await once(fx.server, 'listening');
  try {
    const address = fx.server.address();
    assert.ok(address && typeof address !== 'string');
    return await fn(address.port, fx);
  } finally {
    fx.server.close();
  }
}

async function postJson(port: number, path: string, body: object): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as any, text };
}

async function getJson(port: number, path: string): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as any, text };
}

const ISSUE_PATH = '/api/delivery/final-receipts';

test('AP1 签发正例：真实终态+QC 封存+合格评审+来源链+授予 → 201；同 submissionId+同内容幂等重放原 revision', async () => {
  await withServer({}, async (port) => {
    const first = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.replayed, false);
    assert.equal(first.json.revision, 1);
    const replay = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(replay.status, 201, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.receiptId, first.json.receiptId);
    assert.equal(replay.json.revision, first.json.revision);
  });
});

test('AP2 谎报终态拒绝（服务端权威终态为准，不信申报）；缺独立 QC 封存拒绝（fail-closed）', async () => {
  await withServer({}, async (port) => {
    const mismatch = await postJson(port, ISSUE_PATH, { ...issueBody(), declaredTerminalState: 'PARTIAL' });
    assert.ok(mismatch.status >= 400, mismatch.text);
  });
  await withServer({ qcSealed: false }, async (port) => {
    const missingQc = await postJson(port, ISSUE_PATH, issueBody());
    assert.ok(missingQc.status >= 400, missingQc.text);
  });
});

test('AP3 消费正例：scoring 由受权 run 服务端解析身份；verdict.authorized=true；verifiedArtifact 来自独立 QC 封存', async () => {
  await withServer({}, async (port) => {
    const issued = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(issued.status, 201, issued.text);
    const consume = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1');
    assert.equal(consume.status, 200, consume.text);
    assert.equal(consume.json.verdict.authorized, true);
    assert.equal(consume.json.verdict.consumerRunId, 'run-c1');
    assert.deepEqual(consume.json.verifiedArtifact, { artifactId: 'art-1', revision: 1, sha256: SHA });
    assert.equal(consume.json.receipt.identity.artifactId, 'art-1');
    // 外部 revision 必须按审定 R 核对：传错版本（含传回执存储流水）拒绝，不放行。
    const wrongRevision = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1&revision=2');
    assert.ok(wrongRevision.status >= 400, wrongRevision.text);
  });
});

test('AP4 学习显式身份消费；未授权用途（evaluation）→ authorized=false + 诊断，不放行', async () => {
  await withServer({}, async (port) => {
    const issued = await postJson(port, ISSUE_PATH, issueBody({
      consumer: { consumerRunId: 'run-c1', purpose: 'learning', authorized: true },
    }));
    assert.equal(issued.status, 201, issued.text);
    const learning = await getJson(port, `/api/delivery/final-receipts/consume?purpose=learning&tenantId=${ORG}&projectId=P1&artifactId=art-1&consumerRunId=run-c1`);
    assert.equal(learning.status, 200, learning.text);
    assert.equal(learning.json.verdict.authorized, true);
    const evaluation = await getJson(port, `/api/delivery/final-receipts/consume?purpose=evaluation&tenantId=${ORG}&projectId=P1&artifactId=art-1&consumerRunId=run-c1`);
    assert.equal(evaluation.status, 200);
    assert.equal(evaluation.json.verdict.authorized, false);
    assert.ok(String(evaluation.json.diagnosis).includes('qc-seal'));
  });
});

test('AP5 撤回负例链：撤回后消费拒绝（fail-closed）；缺 reason 拒绝；actor 取鉴权主体', async () => {
  await withServer({}, async (port) => {
    const issued = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(issued.status, 201, issued.text);
    const noReason = await postJson(port, `${ISSUE_PATH}/${issued.json.receiptId}/revoke`, {});
    assert.ok(noReason.status >= 400, noReason.text);
    const revoked = await postJson(port, `${ISSUE_PATH}/${issued.json.receiptId}/revoke`, { reason: 'qc-finding' });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.json.state, 'REVOKED');
    const consumeAfter = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1');
    assert.ok(consumeAfter.status >= 400, consumeAfter.text);
  });
});

test('AP6 身份歧义拒绝（同 run 多个 final 回执）；自报租户与鉴权主体不一致拒绝；学习缺显式身份拒绝', async () => {
  await withServer({
    identityRows: [
      { tenant_id: ORG, project_id: 'P1', artifact_id: 'art-1' },
      { tenant_id: ORG, project_id: 'P1', artifact_id: 'art-2' },
    ],
  }, async (port) => {
    const ambiguous = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1');
    assert.ok(ambiguous.status >= 400, ambiguous.text);
  });
  await withServer({}, async (port) => {
    const crossTenant = await getJson(port, `/api/delivery/final-receipts/consume?purpose=learning&tenantId=OTHER&projectId=P1&artifactId=art-1&consumerRunId=run-c1`);
    assert.ok(crossTenant.status >= 400, crossTenant.text);
    const missingIdentity = await getJson(port, '/api/delivery/final-receipts/consume?purpose=learning&consumerRunId=run-c1');
    assert.ok(missingIdentity.status >= 400, missingIdentity.text);
  });
});

test('AP7 越权主体（model 身份）签发/消费被拒；跨租户不得借他租户来源签发，且跨租户消费不放行', async () => {
  await withServer({ authenticate: () => modelPrincipal }, async (port) => {
    const denied = await postJson(port, ISSUE_PATH, issueBody());
    assert.ok(denied.status >= 400, denied.text);
  });
  await withServer({ authenticate: () => otherTenantPrincipal }, async (port) => {
    const issued = await postJson(port, ISSUE_PATH, issueBody());
    assert.ok(issued.status >= 400, issued.text);
    const consume = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1');
    assert.equal(consume.status, 200);
    assert.equal(consume.json.verdict.authorized, false);
  });
});

test('AP8 开关关闭不挂载（404），不启用签发与消费', async () => {
  const previous = process.env.DELIVERY_FINAL_RECEIPT_V1;
  delete process.env.DELIVERY_FINAL_RECEIPT_V1;
  try {
    await withServer({}, async (port) => {
      const issue = await postJson(port, ISSUE_PATH, issueBody());
      assert.equal(issue.status, 404, issue.text);
      const consume = await getJson(port, '/api/delivery/final-receipts/consume?purpose=scoring&runId=run-p1&consumerRunId=run-c1');
      assert.equal(consume.status, 404, consume.text);
    });
  } finally {
    process.env.DELIVERY_FINAL_RECEIPT_V1 = previous;
  }
});

const errorTextOf = (error: unknown): string => String((error as { detail?: unknown; message?: unknown }).detail
  ?? (error as { message?: unknown }).message ?? '');

test('R6H4 旧 InMemory + 假 DB 仍被生产签发入口明确拒（不弱化围栏）', async () => {
  const now = () => FX.now;
  const oldFakeDb = {
    prepare() { return { get: () => undefined, all: () => [], run: () => ({ changes: 1, rowCount: 1 }) }; },
  };
  const noTxStore = Object.assign(new InMemoryDeliveryFinalReceiptStore(), { db: oldFakeDb });
  const noTx = createFinalReceiptProductionSystem({
    store: noTxStore, db: oldFakeDb as never, sources: {} as never, now,
  });
  assert.throws(() => noTx.service.issueFinalReceipt({} as never), (error: unknown) => {
    assert.ok(error instanceof PlatformError, 'expected PlatformError');
    assert.equal((error as { code?: unknown }).code, 'FENCE_STALE_WRITE_REJECTED');
    assert.match(errorTextOf(error), /production-lock:unavailable \(issue-entry\)/);
    return true;
  });
  const capableDb = {
    prepare() { return { get: () => undefined, all: () => [], run: () => ({ changes: 1, rowCount: 1 }) }; },
    transaction<T>(action: () => T): T { return action(); },
  };
  const unboundStore = Object.assign(new InMemoryDeliveryFinalReceiptStore(), { db: capableDb });
  const unbound = createFinalReceiptProductionSystem({
    store: unboundStore, db: capableDb as never, sources: {} as never, now,
  });
  assert.throws(() => unbound.service.issueFinalReceipt({} as never), (error: unknown) => {
    assert.ok(error instanceof PlatformError, 'expected PlatformError');
    assert.equal((error as { code?: unknown }).code, 'FENCE_STALE_WRITE_REJECTED');
    assert.match(errorTextOf(error), /production-issue-writer:unbound \(issue-entry\)/);
    return true;
  });
  assert.equal(
    unboundStore.deliveryFinalReceiptLatestByArtifact({ tenantId: ORG, projectId: 'P1', artifactId: 'art-1' }),
    undefined,
  );
});

// ── DEC1B：有 ID 真实绑定与重放只核（真 HTTP 入口 + 内存底层连接桩，links 随事务回滚） ──

const DEC_SCOPE = { tenantId: ORG, projectId: 'P1', orgId: ORG, regionId: 'CN' };
const DEC_TRUSTED = { actorId: 'operator1', roleId: 'clinician', now: '2026-12-21T00:00:01.000Z' };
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
const seedDecision = (
  fx: ReturnType<typeof fixture>,
  overrides: Record<string, unknown> = {},
  scope: Record<string, string> = DEC_SCOPE,
  trusted: Record<string, string> = DEC_TRUSTED,
) => {
  const store = createExplicitDecisionStore(fx.db as never);
  return (fx.db as { transaction<T>(fn: () => T): T }).transaction(() =>
    store.appendDecision(scope as never, decisionInput(overrides) as never, trusted as never));
};
const retractSeed = (fx: ReturnType<typeof fixture>, evidenceId = 'ev-1') => {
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
const expectRejectedNoWrites = (fx: ReturnType<typeof fixture>, res: { status: number; text: string }) => {
  assert.ok(res.status >= 400, res.text);
  assert.equal(fx.state.receipts.size, 0);
  assert.equal(fx.state.allocations.length, 0);
  assert.equal(fx.state.outbox.length, 0);
  assert.equal(fx.state.links.length, 0);
};

test('DEC1B-01 有 ID 签发同事务绑定同域同 run/物/版/sha ACTIVE ADOPTED；重放只核不重复；无 ID 不读写决策', async () => {
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    const issued = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(issued.status, 201, issued.text);
    assert.equal(issued.json.replayed, false);
    assert.equal(fx.state.links.length, 1);
    const issuedRow = fx.state.receipts.get(issued.json.receiptId) as Record<string, unknown>;
    assert.equal(typeof issuedRow.created_at, 'string');
    assert.deepEqual(fx.state.links[0], {
      evidence_id: 'ev-1', receipt_id: issued.json.receiptId, tenant_id: ORG, project_id: 'P1',
      org_id: ORG, region_id: 'CN', run_id: 'run-p1', artifact_id: 'art-1', artifact_version: 'v1',
      artifact_revision: 1, artifact_sha256: SHA, bound_by: 'operator1', bound_at: issuedRow.created_at,
    });
    const replay = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(replay.status, 201, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.receiptId, issued.json.receiptId);
    assert.equal(fx.state.links.length, 1);
    assert.equal(fx.state.receiptWrites.length, 1);
  });
  await withServer({}, async (port, fx) => {
    const plain = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(plain.status, 201, plain.text);
    assert.equal(fx.state.links.length, 0);
    assert.equal(fx.state.decisions.length, 0);
    assert.equal(fx.state.decisionOutbox.length, 0);
    const replay = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(replay.status, 201, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(fx.state.links.length, 0);
  });
});

test('DEC1B-02 重放只核原挂同证据同回执未撤回：原无 ID 加 ID 拒、异 ID 拒、撤回/决策撤回拒（不补挂不改挂）', async () => {
  // 原无 ID 回执重放加 ID：不得补挂。
  await withServer({}, async (port, fx) => {
    const plain = await postJson(port, ISSUE_PATH, issueBody());
    assert.equal(plain.status, 201, plain.text);
    seedDecision(fx);
    const added = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(added.status >= 400, added.text);
    assert.equal(fx.state.links.length, 0);
  });
  // 异 ID 重放：不得改挂。
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    seedDecision(fx, { evidenceId: 'ev-2', idempotencyKey: 'idem-2' });
    const issued = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(issued.status, 201, issued.text);
    const other = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-2' }));
    assert.ok(other.status >= 400, other.text);
    assert.equal(fx.state.links.length, 1);
    assert.equal(fx.state.links[0]?.evidence_id, 'ev-1');
  });
  // 决策撤回后重放：拒。
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    const issued = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(issued.status, 201, issued.text);
    retractSeed(fx);
    const replay = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(replay.status >= 400, replay.text);
    assert.equal(fx.state.links.length, 1);
  });
  // 回执撤回后重放：拒（且不新增链接）。
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    const issued = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(issued.status, 201, issued.text);
    const revoked = await postJson(port, `${ISSUE_PATH}/${issued.json.receiptId}/revoke`, { reason: 'qc-finding' });
    assert.equal(revoked.status, 200, revoked.text);
    const replay = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(replay.status >= 400, replay.text);
    assert.equal(fx.state.links.length, 1);
  });
});

test('DEC1B-03 越域/缺决策/错 run/版/sha/非采纳/缺 recorded outbox/已撤回：一律拒且整单回滚零写', async () => {
  const cases: Array<[string, (fx: ReturnType<typeof fixture>) => void]> = [
    ['missing', () => {}],
    ['cross-domain', (fx) => { seedDecision(fx, {}, { ...DEC_SCOPE, tenantId: 'ORG2' }); }],
    ['wrong-run', (fx) => { seedDecision(fx, { runId: 'run-other' }); }],
    ['wrong-version', (fx) => { seedDecision(fx, { target: decTarget({ version: 'v2' }) }); }],
    ['wrong-revision', (fx) => { seedDecision(fx, { target: decTarget({ revision: 2 }) }); }],
    ['wrong-sha', (fx) => { seedDecision(fx, { target: decTarget({ sha256: 'b'.repeat(64) }) }); }],
    ['not-adopted', (fx) => {
      seedDecision(fx);
      const row = fx.state.decisions[0] as Record<string, unknown>;
      row.decision = 'REJECTED';
    }],
    ['missing-outbox', (fx) => {
      seedDecision(fx);
      fx.state.decisionOutbox.splice(0, fx.state.decisionOutbox.length);
    }],
    ['retracted', (fx) => { seedDecision(fx); retractSeed(fx); }],
  ];
  for (const [name, seed] of cases) {
    await withServer({}, async (port, fx) => {
      seed(fx);
      const res = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
      assert.ok(res.status >= 400, `${name}: ${res.text}`);
      expectRejectedNoWrites(fx, res);
      assert.equal(fx.state.txDepth, 0);
    });
  }
});

test('DEC1B-04 链接插入错误注入：签发整单回滚（回执/分配/出站/链接零残留）；修复后同请求可重试成功', async () => {
  await withServer({ failLinkInsert: true }, async (port, fx) => {
    seedDecision(fx);
    const res = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(res.status >= 400, res.text);
    expectRejectedNoWrites(fx, res);
    assert.equal(fx.state.rollbacks >= 1, true);
    assert.equal(fx.state.txDepth, 0);
  });
  await withServer({}, async (port, fx) => {
    const failed = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(failed.status >= 400, failed.text);
    expectRejectedNoWrites(fx, failed);
    seedDecision(fx);
    const retried = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.equal(retried.status, 201, retried.text);
    assert.equal(fx.state.receipts.size, 1);
    assert.equal(fx.state.links.length, 1);
  });
});

test('DEC1B-05 严格可选 evidenceId + 不信任额外域/时钟：伪造 boundAt/actorId/域字段被忽略，非法 ID 拒', async () => {
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    const res = await postJson(port, ISSUE_PATH, issueBody({
      evidenceId: 'ev-1',
      boundAt: '1999-01-01T00:00:00.000Z',
      actorId: 'forged',
      orgId: 'EVIL',
      regionId: 'EVIL',
      decisionScope: { tenantId: 'EVIL', projectId: 'EVIL', orgId: 'EVIL', regionId: 'EVIL' },
      decisionRevision: 99,
    }));
    assert.equal(res.status, 201, res.text);
    assert.equal(fx.state.links.length, 1);
    const link = fx.state.links[0] as Record<string, unknown>;
    const receiptRow = fx.state.receipts.get(res.json.receiptId) as Record<string, unknown>;
    assert.equal(link.bound_at, receiptRow.created_at);
    assert.notEqual(link.bound_at, '1999-01-01T00:00:00.000Z');
    assert.equal(link.bound_by, 'operator1');
    assert.equal(link.tenant_id, ORG);
    assert.equal(link.region_id, 'CN');
    assert.equal(link.artifact_revision, 1);
  });
  for (const bad of [null, '', '  ev-1', 'ev-1 ', 123, {}, true]) {
    await withServer({}, async (port, fx) => {
      seedDecision(fx);
      const res = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: bad }));
      assert.ok(res.status >= 400, `${String(bad)}: ${res.text}`);
      expectRejectedNoWrites(fx, res);
    });
  }
});

test('DEC1B-06 预存同证据其他回执：签发绑定冲突整单回滚，不覆盖既有链接', async () => {
  await withServer({}, async (port, fx) => {
    seedDecision(fx);
    fx.state.links.push({
      evidence_id: 'ev-1', receipt_id: 'rcpt-other', tenant_id: ORG, project_id: 'P1', org_id: ORG, region_id: 'CN',
      run_id: 'run-x', artifact_id: 'art-1', artifact_version: 'v1', artifact_revision: 1,
      artifact_sha256: SHA, bound_by: 'operator1', bound_at: FX.now,
    });
    const res = await postJson(port, ISSUE_PATH, issueBody({ evidenceId: 'ev-1' }));
    assert.ok(res.status >= 400, res.text);
    assert.equal(fx.state.receipts.size, 0);
    assert.equal(fx.state.links.length, 1);
    assert.equal(fx.state.links[0]?.receipt_id, 'rcpt-other');
  });
});
