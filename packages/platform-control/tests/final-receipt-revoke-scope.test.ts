/** EL-03A1 撤回跨域与签发资源授权测试：服务层受信资源授权（非仅 actor+reason）、
 *  串行器内重读复验再迁移、越域/错项目零写、拒绝与不存在不泄露详情、状态单向与留痕，
 *  以及 HTTP 路由真实接线（粗鉴权 → 已验证回执不可变作用域 → 真实项目授权；签发对实际项目鉴权）。
 *  全部纯内存（无 PG/无构建）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type PlatformAction, type Principal } from '../src/policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { createFinalReceiptRoutes } from '../src/delivery/final-receipt-routes.js';
import {
  createInMemoryFinalReceiptSystem,
  type InMemoryFinalReceiptEvidence,
  type InMemoryQcVerdictRow,
  type InMemoryReviewOutcomeRow,
} from '../src/delivery/final-receipt-wiring.js';
import type { FinalReceiptIssueRequest, FinalReceiptRevokeInput } from '../src/delivery/final-receipt-service.js';
import type {
  DeliveryFinalReceiptIdentity,
  DeliveryFinalReceiptStorePort,
} from '../src/delivery/final-receipt-store.js';
import type { ResolvedProvenance } from '../src/delivery/provenance-check.js';
import type { CurrentEligibility } from '../src/delivery/revision-allocator.js';

const SHA_1 = 'a'.repeat(64);
const SNAPSHOT = 'c'.repeat(64);
const PATH_1 = 'workspace/run-1/revisions/1/dvp.xlsx';
const NOW = '2026-12-22T00:00:00.000Z';
const ORG = 'org-1';
const REGION = 'region-1';
const BASE_SCOPE = {
  orgId: ORG,
  regionId: REGION,
  projectId: 'proj-1',
  sceneId: 'scene-dvp',
  formationVersion: '1.0.0',
};

const qcRow = (projectId: string, patch: Partial<InMemoryQcVerdictRow> = {}): InMemoryQcVerdictRow => ({
  tenantId: ORG, projectId, artifactId: 'artifact-1', sha256: SHA_1,
  reviewAttemptId: 'attempt-1', verdict: 'APPROVED', revision: 1, targetReceiptId: 'rev-1', ...patch,
});
const reviewRow = (projectId: string, patch: Partial<InMemoryReviewOutcomeRow> = {}): InMemoryReviewOutcomeRow => ({
  tenantId: ORG, projectId, artifactId: 'artifact-1', reviewAttemptId: 'attempt-1',
  receiptId: 'rev-1', sha256: SHA_1, qualified: true, revision: 1, ...patch,
});
const eligibilityRow = (): CurrentEligibility & { revision?: number } => ({
  reviewAttemptId: 'attempt-1', state: 'ELIGIBLE', snapshotDigest: SNAPSHOT, revision: 1,
});
const provenanceOf = (projectId: string): ResolvedProvenance => ({
  producerRunId: 'run-lead-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  snapshotDigest: SNAPSHOT,
  scope: { ...BASE_SCOPE, projectId },
  tenantId: ORG,
  roleId: 'dm-lead',
  artifactId: 'artifact-1',
});

const evidenceOf = (projectId: string): InMemoryFinalReceiptEvidence => ({
  terminalStates: new Map([['run-lead-1', 'COMPLETE']]),
  qcVerdicts: [qcRow(projectId)],
  reviewOutcomes: [reviewRow(projectId)],
  provenance: new Map([['run-lead-1', provenanceOf(projectId)]]),
  artifactDigests: new Map([[PATH_1, SHA_1]]),
  currentEligibility: new Map([['attempt-1', eligibilityRow()]]),
  consumerAuthorization: null,
});

const requestOf = (projectId: string, patch: Partial<FinalReceiptIssueRequest> = {}): FinalReceiptIssueRequest => ({
  scope: { ...BASE_SCOPE, projectId },
  tenantId: ORG,
  artifactId: 'artifact-1',
  producerRunId: 'run-lead-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'submission-1',
  artifact: { path: PATH_1, sha256: SHA_1, sizeBytes: 10, mediaType: 'xlsx' },
  digests: { guidance: SNAPSHOT, knowledgeManifest: SNAPSHOT, input: SNAPSHOT },
  eligibility: { frozenAt: NOW, snapshotDigest: SNAPSHOT },
  consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
  producer: { roleId: 'dm-lead', modelId: 'host-model-1' },
  ...patch,
});

const setup = (projectId = 'proj-1') => {
  let current = NOW;
  const system = createInMemoryFinalReceiptSystem(evidenceOf(projectId), { now: () => current });
  const issued = system.service.issueFinalReceipt(requestOf(projectId));
  return { ...system, issued, setNow: (value: string) => { current = value; } };
};

const captureError = (action: () => unknown): PlatformError => {
  try {
    action();
  } catch (error) {
    if (!(error instanceof PlatformError)) throw error;
    return error;
  }
  throw new Error('expected PlatformError');
};

const captureReject = async (action: () => Promise<unknown>): Promise<PlatformError> => {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof PlatformError)) throw error;
    return error;
  }
  throw new Error('expected PlatformError rejection');
};

const principalOf = (patch: Partial<Principal> = {}): Principal => ({
  actorId: 'operator-1', kind: 'operator', orgId: ORG, region: REGION, ...patch,
});

const routeDeps = (
  store: unknown,
  authorize: (principal: Principal, action: PlatformAction, resource?: { projectId?: string; orgId?: string }) => void,
) => {
  const routes = createFinalReceiptRoutes({
    store,
    db: {} as unknown as PgConnection,
    authorize,
    now: () => NOW,
  });
  assert.ok(routes !== null, 'routes must mount for valid store');
  return routes;
};

test('EL-03A1 服务正向：受信资源授权后单次撤回留痕（ACTIVE→REVOKED），重复撤回拒绝且不覆写', () => {
  const { service, store, issued, setNow } = setup();
  const authorized: unknown[] = [];
  const revoked = service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1',
    reason: 'withdrawn by review',
    authorization: (resource) => {
      authorized.push(resource);
      return resource.tenantId === ORG && resource.orgId === ORG
        && resource.projectId === 'proj-1' && resource.regionId === REGION;
    },
  });
  assert.equal(authorized.length, 1);
  assert.equal(revoked.state, 'REVOKED');
  assert.equal(revoked.previousState, 'ACTIVE');
  assert.equal(revoked.revokedBy, 'operator-1');
  assert.equal(revoked.revokedReason, 'withdrawn by review');
  assert.equal(revoked.stateChangedAt, NOW);
  const stored = store.deliveryFinalReceiptGet(issued.receiptId);
  assert.equal(stored?.receipt.state, 'REVOKED');
  // 状态单向：再次撤回（不同 actor/reason/time）拒绝且原留痕不被覆写。
  setNow('2026-12-22T00:05:00.000Z');
  const conflict = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-2', reason: 'second attempt', authorization: () => true,
  }));
  assert.equal(conflict.code, 'FINAL_RECEIPT_CONFLICT');
  const after = store.deliveryFinalReceiptGet(issued.receiptId);
  assert.equal(after?.receipt.revokedBy, 'operator-1');
  assert.equal(after?.receipt.revokedReason, 'withdrawn by review');
  assert.equal(after?.receipt.stateChangedAt, NOW);
});

test('EL-03A1 服务反向：缺受信资源授权/越域拒绝零写，拒绝与不存在同一错误不泄露详情', () => {
  const { service, store, issued } = setup();
  const before = JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt);
  // 仅 actor+reason、缺授权回调（伪造调用）必须拒绝。
  const noAuth = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1',
    reason: 'r',
    authorization: undefined as unknown as never,
  }));
  assert.equal(noAuth.code, 'FINAL_RECEIPT_INVALID');
  assert.match(noAuth.message, /authorization:required/);
  // 越域/错项目授权返回 false → 拒绝；与不存在回执同一 code+message（不泄露是否存在/归属）。
  const denied = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r', authorization: (resource) => resource.tenantId === 'other-org',
  }));
  const missing = captureError(() => service.revokeFinalReceipt('rcpt-missing', {
    actor: 'operator-1', reason: 'r', authorization: () => true,
  }));
  assert.equal(denied.code, 'FINAL_RECEIPT_INVALID');
  assert.equal(denied.message, missing.message);
  // 授权回调抛 AuthorizationError 同样归一为同一答复；非授权异常显式抛出。
  const thrownDenied = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r',
    authorization: () => { throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'work.delivery'); },
  }));
  assert.equal(thrownDenied.message, missing.message);
  assert.throws(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r',
    authorization: () => { throw new Error('boom'); },
  }), /boom/);
  // actor/reason 缺失拒绝，且全部失败尝试零写。
  const noReason = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: '  ', authorization: () => true,
  }));
  assert.equal(noReason.code, 'FINAL_RECEIPT_INVALID');
  assert.equal(JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt), before);
});

test('EL-03A1 服务串行器：串行器内重读复验后迁移；迁移失败零写且不改原状态', () => {
  const { service, store, issued } = setup();
  const events: string[] = [];
  const port = store as unknown as DeliveryFinalReceiptStorePort;
  const originalGet = port.deliveryFinalReceiptGet.bind(store);
  const originalTransition = port.deliveryFinalReceiptTransition.bind(store);
  port.deliveryFinalReceiptGet = (receiptId) => { events.push('get'); return originalGet(receiptId); };
  port.deliveryFinalReceiptTransition = (receiptId, change) => { events.push('transition'); return originalTransition(receiptId, change); };
  port.withArtifactSerialization = <T>(identity: DeliveryFinalReceiptIdentity, action: () => T): T => {
    events.push(`serialize:${identity.tenantId}:${identity.projectId}:${identity.artifactId}`);
    return action();
  };
  try {
    service.revokeFinalReceipt(issued.receiptId, {
      actor: 'operator-1', reason: 'serialized',
      authorization: () => { events.push('authorize'); return true; },
    });
    // 首次读取定位不可变身份 → 串行器 → 串行器内重读 → 授权 → 迁移。
    assert.deepEqual(events, [
      'get',
      `serialize:${ORG}:proj-1:artifact-1`,
      'get',
      'authorize',
      'transition',
    ]);
  } finally {
    port.deliveryFinalReceiptGet = originalGet;
    port.deliveryFinalReceiptTransition = originalTransition;
    delete port.withArtifactSerialization;
  }
  // 串行器内迁移抛错（模拟写入失败）：回执保持原状态，无半写。
  const { service: failing, store: failStore, issued: failIssued } = setup();
  const failPort = failStore as unknown as DeliveryFinalReceiptStorePort;
  const originalFailTransition = failPort.deliveryFinalReceiptTransition.bind(failStore);
  failPort.deliveryFinalReceiptTransition = () => { throw new PlatformError('FINAL_RECEIPT_CONFLICT', 'store-write-failed'); };
  try {
    const err = captureError(() => failing.revokeFinalReceipt(failIssued.receiptId, {
      actor: 'operator-1', reason: 'will-fail', authorization: () => true,
    }));
    assert.equal(err.code, 'FINAL_RECEIPT_CONFLICT');
    const stored = failStore.deliveryFinalReceiptGet(failIssued.receiptId);
    assert.equal(stored?.receipt.state, 'ACTIVE');
    assert.equal(stored?.receipt.revokedBy, null);
    assert.equal(stored?.receipt.revokedReason, null);
  } finally {
    failPort.deliveryFinalReceiptTransition = originalFailTransition;
  }
});

test('EL-03A1 路由真调用：撤回粗鉴权→已验证回执不可变作用域→真实项目授权，成功留痕', async () => {
  const { store, issued } = setup();
  const calls: Array<{ action: PlatformAction; resource: { orgId?: string; projectId?: string } | undefined }> = [];
  const authorize = (principal: Principal, action: PlatformAction, resource?: { orgId?: string; projectId?: string }): void => {
    calls.push({ action, resource });
    void principal;
  };
  const routes = routeDeps(store, authorize);
  const reply = await routes.handle(
    'POST',
    ['api', 'delivery', 'final-receipts', issued.receiptId, 'revoke'],
    new URLSearchParams(),
    async () => ({ reason: 'revoked-by-operator' }),
    principalOf(),
  );
  assert.equal(reply?.status, 200);
  assert.equal((reply?.body as { state: string }).state, 'REVOKED');
  // 粗鉴权 + 由已验证回执不可变 scope 得到的真实资源（orgId+projectId）。
  assert.deepEqual(calls.map((call) => call.action), ['work.delivery', 'work.delivery']);
  assert.deepEqual(calls[1]?.resource, { orgId: ORG, projectId: 'proj-1' });
  const stored = store.deliveryFinalReceiptGet(issued.receiptId)?.receipt;
  assert.equal(stored?.state, 'REVOKED');
  assert.equal(stored?.revokedBy, 'operator-1');
  assert.equal(stored?.revokedReason, 'revoked-by-operator');
  assert.equal(stored?.stateChangedAt, NOW);
});

test('EL-03A1 路由反向：跨租户/缺 region/错项目授权拒绝零写，与不存在同答复；伪报拒绝', async () => {
  const { store, issued } = setup();
  const calls: Array<{ action: PlatformAction; resource: { orgId?: string; projectId?: string } | undefined }> = [];
  const authorize = (principal: Principal, action: PlatformAction, resource?: { orgId?: string; projectId?: string }): void => {
    calls.push({ action, resource });
    void principal;
  };
  const routes = routeDeps(store, authorize);
  const invoke = (principal: Principal, id: string, body: unknown = { reason: 'r' }) =>
    routes.handle('POST', ['api', 'delivery', 'final-receipts', id, 'revoke'], new URLSearchParams(), async () => body, principal);
  const before = JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt);
  const crossOrg = await captureReject(() => invoke(principalOf({ orgId: 'org-2' }), issued.receiptId));
  const noRegion = await captureReject(() => invoke(principalOf({ region: undefined }), issued.receiptId));
  const missing = await captureReject(() => invoke(principalOf(), 'rcpt-missing'));
  for (const denied of [crossOrg, noRegion]) {
    assert.equal(denied.code, missing.code);
    assert.equal(denied.message, missing.message);
  }
  // 跨租户/缺上下文均未对资源发起授权（只有粗鉴权、无 resource 调用），且原回执不变。
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.action === 'work.delivery' && call.resource === undefined));
  assert.equal(JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt), before);
  // 伪报 tenantId 与受信主体不符直接拒绝（不信请求自报）。
  const forged = await captureReject(() => invoke(principalOf(), issued.receiptId, { reason: 'r', tenantId: 'org-2' }));
  assert.equal(forged.code, 'FINAL_RECEIPT_INVALID');
  assert.match(forged.message, /tenant:self-report-mismatch/);
  assert.equal(JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt), before);
  // 错项目：回执真实项目 proj-2，请求自报 proj-1；授权实际收到 proj-2 并被拒 → 零写、与不存在同答复。
  const other = setup('proj-2');
  const otherCalls: Array<{ action: PlatformAction; resource: { orgId?: string; projectId?: string } | undefined }> = [];
  const otherRoutes = routeDeps(other.store, (principal, action, resource) => {
    otherCalls.push({ action, resource });
    void principal;
    if (resource?.projectId === 'proj-2') throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'work.delivery');
  });
  const otherBefore = JSON.stringify(other.store.deliveryFinalReceiptGet(other.issued.receiptId)?.receipt);
  const wrongProject = await captureReject(() => otherRoutes.handle(
    'POST',
    ['api', 'delivery', 'final-receipts', other.issued.receiptId, 'revoke'],
    new URLSearchParams(),
    async () => ({ reason: 'r', projectId: 'proj-1', tenantId: ORG }),
    principalOf(),
  ));
  const otherMissing = await captureReject(() => otherRoutes.handle(
    'POST',
    ['api', 'delivery', 'final-receipts', 'rcpt-missing', 'revoke'],
    new URLSearchParams(),
    async () => ({ reason: 'r' }),
    principalOf(),
  ));
  assert.equal(wrongProject.message, otherMissing.message);
  assert.deepEqual(otherCalls[1]?.resource, { orgId: ORG, projectId: 'proj-2' });
  assert.equal(JSON.stringify(other.store.deliveryFinalReceiptGet(other.issued.receiptId)?.receipt), otherBefore);
});

test('EL-03A1 路由签发：对请求实际项目鉴权，scope.orgId 伪报不符拒绝且不误授权', async () => {
  const { store } = setup();
  const calls: Array<{ action: PlatformAction; resource: { orgId?: string; projectId?: string } | undefined }> = [];
  const routes = routeDeps(store, (principal, action, resource) => {
    calls.push({ action, resource });
    void principal;
    if (resource?.projectId === 'proj-denied') throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'work.delivery');
  });
  await assert.rejects(() => routes.handle(
    'POST',
    ['api', 'delivery', 'final-receipts'],
    new URLSearchParams(),
    async () => ({ scope: { projectId: 'proj-denied' }, producer: {} }),
    principalOf(),
  ), (error: unknown) => error instanceof AuthorizationError);
  assert.deepEqual(calls, [
    { action: 'work.delivery', resource: undefined },
    { action: 'work.delivery', resource: { orgId: ORG, projectId: 'proj-denied' } },
  ]);
  // 请求自报 scope.orgId 与受信主体不符：拒绝且不做资源授权。
  calls.length = 0;
  await assert.rejects(() => routes.handle(
    'POST',
    ['api', 'delivery', 'final-receipts'],
    new URLSearchParams(),
    async () => ({ scope: { orgId: 'org-evil', projectId: 'proj-1' }, producer: {} }),
    principalOf(),
  ), (error: unknown) => error instanceof PlatformError && /scope\.orgId:self-report-mismatch/.test(error.message));
  assert.deepEqual(calls, [{ action: 'work.delivery', resource: undefined }]);
});

const captureRejectCode = async (action: () => Promise<unknown>): Promise<{ code: unknown; message: string }> => {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
    return { code: (error as { code?: unknown }).code, message: error.message };
  }
  throw new Error('expected rejection');
};

test('EL-03A2 服务授权回调：只认严格 true，保留 this，异步/thenable/非 true 拒绝零写且无未处理拒绝', async () => {
  const { service, store, issued } = setup();
  const before = JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt);
  const missingMsg = captureError(() => service.revokeFinalReceipt('rcpt-missing', {
    actor: 'operator-1', reason: 'r', authorization: () => true,
  })).message;
  // 非严格 true：false/数字/字符串/null/undefined/对象一律拒，且与不存在同一错误。
  for (const value of [false, 1, 'true', null, undefined, {}]) {
    const err = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
      actor: 'operator-1', reason: 'r', authorization: () => value as unknown as boolean,
    }));
    assert.equal(err.code, 'FINAL_RECEIPT_INVALID');
    assert.equal(err.message, missingMsg);
  }
  // 保留 this（回调以 input 对象为 this）。
  let thisSeen: unknown;
  const withThis = {
    actor: 'operator-1',
    reason: 'r',
    authorization(this: unknown) { thisSeen = this; return false; },
  };
  captureError(() => service.revokeFinalReceipt(issued.receiptId, withThis as unknown as FinalReceiptRevokeInput));
  assert.equal(thisSeen, withThis);
  // 异步返回（即使 resolve true）：挂接拒绝处理防未处理 rejection，按拒绝处理零写。
  const rejectedPromise = Promise.reject(new Error('async-deny'));
  const asyncResolve = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r', authorization: () => Promise.resolve(true) as unknown as boolean,
  }));
  assert.equal(asyncResolve.message, missingMsg);
  const asyncReject = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r', authorization: () => rejectedPromise as unknown as boolean,
  }));
  assert.equal(asyncReject.message, missingMsg);
  // 自定义 thenable：必须挂接拒绝处理（onRejected 为函数），并按拒绝处理。
  let rejectedHandlerAttached = false;
  const thenable = {
    then(_resolve: unknown, reject?: unknown) {
      rejectedHandlerAttached = typeof reject === 'function';
      return Promise.resolve();
    },
  };
  const thenableErr = captureError(() => service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'r', authorization: () => thenable as unknown as boolean,
  }));
  assert.equal(rejectedHandlerAttached, true);
  assert.equal(thenableErr.message, missingMsg);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.stringify(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt), before);
  // 严格 true 仍可正常撤回（前置失败零写未破坏状态）。
  const revoked = service.revokeFinalReceipt(issued.receiptId, {
    actor: 'operator-1', reason: 'ok', authorization: () => true,
  });
  assert.equal(revoked.state, 'REVOKED');
});

test('EL-03A2 服务重读复验：串行器内 scope 漂移/摘要漂移均拒绝零写', () => {
  // scope 漂移：串行器内重读到另一张有效回执（不同 receiptId/scope）→ receipt:scope-changed，零写。
  const first = setup('proj-1');
  const other = setup('proj-2');
  const otherStored = other.store.deliveryFinalReceiptGet(other.issued.receiptId);
  assert.ok(otherStored !== undefined);
  const scopePort = first.store as unknown as DeliveryFinalReceiptStorePort;
  const scopeOriginalGet = scopePort.deliveryFinalReceiptGet.bind(first.store);
  const scopeOriginalTransition = scopePort.deliveryFinalReceiptTransition.bind(first.store);
  let scopeReads = 0;
  const scopeTransitions: string[] = [];
  scopePort.deliveryFinalReceiptGet = (receiptId) => {
    scopeReads += 1;
    return scopeReads === 1 ? scopeOriginalGet(receiptId) : otherStored;
  };
  scopePort.deliveryFinalReceiptTransition = (receiptId, change) => {
    scopeTransitions.push(change.to);
    return scopeOriginalTransition(receiptId, change);
  };
  try {
    const err = captureError(() => first.service.revokeFinalReceipt(first.issued.receiptId, {
      actor: 'operator-1', reason: 'r', authorization: () => true,
    }));
    assert.equal(err.code, 'FINAL_RECEIPT_INVALID');
    assert.match(err.message, /receipt:scope-changed/);
    assert.deepEqual(scopeTransitions, []);
    assert.equal(scopeOriginalGet(first.issued.receiptId)?.receipt.state, 'ACTIVE');
  } finally {
    scopePort.deliveryFinalReceiptGet = scopeOriginalGet;
    scopePort.deliveryFinalReceiptTransition = scopeOriginalTransition;
  }
  // 摘要漂移：串行器内重读到摘要被改的回执 → 拒绝且零写。
  const second = setup('proj-1');
  const digestPort = second.store as unknown as DeliveryFinalReceiptStorePort;
  const digestOriginalGet = digestPort.deliveryFinalReceiptGet.bind(second.store);
  const originalStored = digestOriginalGet(second.issued.receiptId);
  assert.ok(originalStored !== undefined);
  const digestOriginalTransition = digestPort.deliveryFinalReceiptTransition.bind(second.store);
  let digestReads = 0;
  let digestTransitions = 0;
  digestPort.deliveryFinalReceiptGet = (receiptId) => {
    digestReads += 1;
    return digestReads === 1
      ? digestOriginalGet(receiptId)
      : { receipt: { ...originalStored.receipt }, receiptDigest: '0'.repeat(64) };
  };
  digestPort.deliveryFinalReceiptTransition = (receiptId, change) => {
    digestTransitions += 1;
    return digestOriginalTransition(receiptId, change);
  };
  try {
    const err = captureError(() => second.service.revokeFinalReceipt(second.issued.receiptId, {
      actor: 'operator-1', reason: 'r', authorization: () => true,
    }));
    assert.equal(err.code, 'FINAL_RECEIPT_INVALID');
    assert.equal(digestTransitions, 0);
    assert.equal(digestOriginalGet(second.issued.receiptId)?.receipt.state, 'ACTIVE');
  } finally {
    digestPort.deliveryFinalReceiptGet = digestOriginalGet;
    digestPort.deliveryFinalReceiptTransition = digestOriginalTransition;
  }
});

test('EL-03A2 路由授权契约：保留 this，false/异步/thenable/非契约返回拒绝；粗/细授权零写', async () => {
  const { store, issued } = setup();
  const thisSeen: unknown[] = [];
  const deps = {
    store,
    db: {} as unknown as PgConnection,
    authorize(this: unknown, _principal: Principal, _action: PlatformAction, _resource?: { orgId?: string; projectId?: string }): unknown {
      thisSeen.push(this);
      return undefined;
    },
    now: () => NOW,
  };
  const okRoutes = createFinalReceiptRoutes(deps as never);
  assert.ok(okRoutes !== null);
  // 保留 this：粗鉴权与细授权调用均以注入 deps 对象为 this。
  const reply = await okRoutes.handle('POST', ['api', 'delivery', 'final-receipts', issued.receiptId, 'revoke'], new URLSearchParams(), async () => ({ reason: 'ok' }), principalOf());
  assert.equal(reply?.status, 200);
  assert.ok(thisSeen.length >= 2 && thisSeen.every((seen) => seen === deps));
  // 以下用未动回执测试各拒绝情形（均须零写）。
  const fresh = setup();
  const freshBefore = JSON.stringify(fresh.store.deliveryFinalReceiptGet(fresh.issued.receiptId)?.receipt);
  const runWithAuthorize = async (authorize: unknown) => {
    const routes = createFinalReceiptRoutes({
      store: fresh.store,
      db: {} as unknown as PgConnection,
      authorize: authorize as never,
      now: () => NOW,
    });
    assert.ok(routes !== null);
    return captureRejectCode(() => routes.handle(
      'POST',
      ['api', 'delivery', 'final-receipts', fresh.issued.receiptId, 'revoke'],
      new URLSearchParams(),
      async () => ({ reason: 'r' }),
      principalOf(),
    ));
  };
  let thenableRejectionAttached = false;
  const thenableResult = () => ({
    then(_resolve: unknown, reject?: unknown) {
      thenableRejectionAttached = typeof reject === 'function';
      return Promise.resolve();
    },
  });
  // 粗授权：false/true/异步 Promise/thenable 等非契约返回 → AuthorizationError，零写且不进资源级。
  for (const authorize of [() => false, () => true, () => Promise.reject(new Error('async-coarse')), thenableResult]) {
    const err = await runWithAuthorize(authorize);
    assert.equal(err.code, 'PLATFORM_AUTHORIZATION_DENIED');
    assert.match(err.message, /authorize:contract:work\.delivery/);
    assert.equal(JSON.stringify(fresh.store.deliveryFinalReceiptGet(fresh.issued.receiptId)?.receipt), freshBefore);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thenableRejectionAttached, true);
  // 细授权（资源级）：false/true/异步 Promise/thenable → 拒绝且与不存在同答复，零写。
  for (const fine of [() => false, () => true, () => Promise.reject(new Error('async-fine')), thenableResult]) {
    let calls = 0;
    const err = await runWithAuthorize(function (this: unknown) {
      calls += 1;
      return calls === 1 ? undefined : (fine as () => unknown)();
    });
    assert.equal(err.code, 'FINAL_RECEIPT_INVALID');
    assert.match(err.message, /receipt:not-found/);
    assert.equal(JSON.stringify(fresh.store.deliveryFinalReceiptGet(fresh.issued.receiptId)?.receipt), freshBefore);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thenableRejectionAttached, true);
  // 粗授权抛 AuthorizationError 亦拒绝零写。
  const thrown = await runWithAuthorize(() => { throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'work.delivery'); });
  assert.equal(thrown.code, 'PLATFORM_AUTHORIZATION_DENIED');
  assert.equal(JSON.stringify(fresh.store.deliveryFinalReceiptGet(fresh.issued.receiptId)?.receipt), freshBefore);
});

test('EL-03A2 路由签发：缺失/空白 region 早拒且不资源授权；scope.regionId 伪报拒绝', async () => {
  const { store } = setup();
  const calls: Array<{ action: PlatformAction; resource: { orgId?: string; projectId?: string } | undefined }> = [];
  const routes = routeDeps(store, (principal, action, resource) => { calls.push({ action, resource }); void principal; });
  const body = { scope: { projectId: 'proj-1', sceneId: 's', formationVersion: '1' }, producer: {} };
  // 缺 region / 空白 region：早拒（principal.region:required），仅粗鉴权、不做资源授权。
  for (const patch of [{ region: undefined }, { region: '   ' }]) {
    calls.length = 0;
    await assert.rejects(() => routes.handle(
      'POST', ['api', 'delivery', 'final-receipts'], new URLSearchParams(), async () => body, principalOf(patch),
    ), (error: unknown) => error instanceof PlatformError && error.code === 'FINAL_RECEIPT_INVALID' && /principal\.region:required/.test(error.message));
    assert.deepEqual(calls, [{ action: 'work.delivery', resource: undefined }]);
  }
  // 请求自报 scope.regionId 与受信主体不符：拒绝且不做资源授权。
  calls.length = 0;
  await assert.rejects(() => routes.handle(
    'POST', ['api', 'delivery', 'final-receipts'], new URLSearchParams(),
    async () => ({ scope: { projectId: 'proj-1', regionId: 'region-evil' }, producer: {} }), principalOf(),
  ), (error: unknown) => error instanceof PlatformError && /scope\.regionId:self-report-mismatch/.test(error.message));
  assert.deepEqual(calls, [{ action: 'work.delivery', resource: undefined }]);
});
