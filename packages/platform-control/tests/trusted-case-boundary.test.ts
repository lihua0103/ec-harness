/** EL-06 M12（CR01–05/07 返工，非 PG 定点）：
 *  - 真实 Run 形状：内部受信绑定在记录顶层随 runs 铺平持久化，写入拒绝同名注入（含 context 嵌套）；
 *  - HTTP/Cordis 输出投影去除内部键（含嵌套）并保留 roundId，不以入参白名单替代；
 *  - 恢复对账统一可信读校结构/摘要/冲突；受管旧记录无绑定明确隔离不派发不重复创建；普通任务不误伤；
 *  - 两派发适配器在缺端口/查无/错域/错摘要时创建前零写入，合法绑定按真实 Run 形状重放一致。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RunRepository } from '../src/runs.js';
import { publicRun as httpPublicRun } from '../src/http.js';
import { publicRun as cordisPublicRun } from '../src/cordis.js';
import { PlatformError } from '../src/registry.js';
import { validateDispatchRequest } from '../src/learning/review-dispatch.js';
import { reviewCaseArtifact, type ReviewCaseRef } from '../src/learning/review-job.js';
import { curationCaseArtifact, type CurationCaseRef } from '../src/learning/knowledge-curation-job.js';
import {
  assertTrustedCaseReplay,
  resolveTrustedCaseBinding,
  trustedCaseBindingOfRun,
  withInternalTrustedCaseBinding,
} from '../src/learning/trusted-case-binding.js';
import { createKnowledgeReviewDispatch } from '../src/learning/review-dispatch.js';
import { createKnowledgeCurationDispatch } from '../src/learning/knowledge-curation-dispatch.js';
import { resolveRecoveryAction, runScopeOf } from '../src/scheduling/progress-reconciliation.js';
import { KNOWLEDGE_CURATION_PATCH_YAML } from '../src/scenarios/knowledge-curation.js';
import type { PlatformControlService } from '../src/service.js';

const refShape = {
  caseId: 'case-1', pluginId: 'dm-dvp', orgId: 'org-a', projectId: 'proj-1', region: 'test',
  sourceEvent: { eventId: 'ev-1', kind: 'run.failed', runId: 'run-src-1' },
};
const bindingOf = (over: Record<string, string> = {}) => resolveTrustedCaseBinding(
  { ...refShape, ...over }, async () => ({ ...refShape, ...over }), 'kreview:case-1:1',
);
const scope = { tenantId: 'org-a', projectId: 'proj-1' };
const hasInternalKeyDeep = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(hasInternalKeyDeep);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(([key, item]) =>
    key === 'internalTrustedCaseBinding' || key === 'roleLensBinding' || hasInternalKeyDeep(item));
};

test('CR01：真实 Run 形状=顶层 internalTrustedCaseBinding（经 runs 铺平持久化）；同名注入/坏绑定拒绝', async () => {
  const binding = await bindingOf();
  const inserted: any[] = [];
  const store = {
    workGet: () => undefined,
    transaction: <T>(fn: () => T): T => fn(),
    runInsert: (record: any) => { inserted.push(record); },
    inputInsert: () => {}, outboxEnqueue: () => {}, audit: () => {},
  } as any;
  const repo = new RunRepository(store);
  const app = { appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'rel', plan: { planDigest: 'plan' }, draft: { descriptor: {} } } as any;
  const rec = repo.create(app, {}, 'actor', null, null, {
    internalTrustedCaseBinding: binding,
    context: { goal: 'g', previousRuns: [], truncated: false },
  } as any);
  assert.deepEqual((rec as any).internalTrustedCaseBinding, binding);
  assert.deepEqual((inserted[0] as any).internalTrustedCaseBinding, binding, '落库记录顶层携带绑定');
  // 真实持久化形状（JSON 往返）仍可读回同一绑定，且不信任嵌套 context。
  const roundTripped = JSON.parse(JSON.stringify(inserted[0]));
  assert.deepEqual(trustedCaseBindingOfRun(roundTripped), binding);
  assert.equal(trustedCaseBindingOfRun({ context: { internalTrustedCaseBinding: binding } }), undefined, '嵌套 context 不被信任');
  // 写入拒绝嵌套同名注入 / 顶层坏绑定；服务端守卫拒绝已有同名键。
  assert.throws(
    () => repo.create(app, {}, 'actor', null, null, { context: { goal: 'g', previousRuns: [], truncated: false, internalTrustedCaseBinding: { forged: true } } } as any),
    (e: unknown) => e instanceof PlatformError && e.code === 'TRUSTED_CASE_BINDING_INJECTED',
  );
  assert.throws(
    () => repo.create(app, {}, 'actor', null, null, { internalTrustedCaseBinding: { forged: true } } as any),
    (e: unknown) => e instanceof PlatformError && e.code === 'TRUSTED_CASE_BINDING_INVALID',
  );
  assert.throws(
    () => withInternalTrustedCaseBinding({ context: { internalTrustedCaseBinding: { forged: true } } }, binding),
    (e: unknown) => e instanceof PlatformError && e.code === 'TRUSTED_CASE_BINDING_INJECTED',
  );
});

test('CR02：统一可信读校结构/摘要/冲突；错域/错摘要/旧记录隔离，普通任务不误伤', async () => {
  const binding = await bindingOf();
  assert.deepEqual(trustedCaseBindingOfRun({ internalTrustedCaseBinding: binding }), binding);
  assert.equal(trustedCaseBindingOfRun({ internalTrustedCaseBinding: { ...binding, orgId: 'org-b' } }), undefined, '结构被改摘要不符');
  assert.equal(trustedCaseBindingOfRun({ internalTrustedCaseBinding: { ...binding, bindingDigest: 'x'.repeat(64) } }), undefined);
  assert.equal(trustedCaseBindingOfRun({ internalTrustedCaseBinding: { ...binding, sourceEvent: undefined } }), undefined, '结构缺 sourceEvent');
  assert.equal(
    trustedCaseBindingOfRun({ internalTrustedCaseBinding: binding, knowledge: { orgId: 'other' } }),
    undefined, '与已落库 knowledge 冲突 → 不可信',
  );
  assert.equal(
    trustedCaseBindingOfRun({ internalTrustedCaseBinding: binding, workspace: { projectId: 'other' } }),
    undefined, '与已落库 workspace 冲突 → 不可信',
  );
  // 受管旧记录（无绑定）即便 knowledge/workspace 匹配也只隔离，不派发不结算。
  const legacy = { runId: 'r-legacy', snapshot: { state: 'QUEUED' }, knowledge: { orgId: 'org-a' }, workspace: { projectId: 'proj-1' } };
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope, run: legacy }),
    { kind: 'PARKED', reason: 'SCOPE_MISMATCH' },
  );
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kcurate:case-1:1', scope, run: { ...legacy, snapshot: { state: 'SUCCEEDED' } } }),
    { kind: 'PARKED', reason: 'SCOPE_MISMATCH' },
    '旧记录无绑定不得结算',
  );
  // 只带嵌套伪造绑定同样不算受信。
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope, run: { ...legacy, context: { internalTrustedCaseBinding: binding } } as never }),
    { kind: 'PARKED', reason: 'SCOPE_MISMATCH' },
  );
  // 普通任务不误伤：同样记录按既有 knowledge/workspace 正常派发。
  assert.deepEqual(resolveRecoveryAction({ jobId: 'run-legacy', scope, run: legacy }), { kind: 'DISPATCH', runId: 'r-legacy', scope });
  // 受管 + 合法绑定：同 scope 派发；错域/错摘要/冲突均隔离。
  const trustedRun = { runId: 'r-1', snapshot: { state: 'QUEUED' }, internalTrustedCaseBinding: binding };
  assert.deepEqual(resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope, run: trustedRun }),
    { kind: 'DISPATCH', runId: 'r-1', scope });
  assert.deepEqual(resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope: { tenantId: 'org-b', projectId: 'proj-1' }, run: trustedRun }),
    { kind: 'PARKED', reason: 'SCOPE_MISMATCH' });
  assert.deepEqual(resolveRecoveryAction({
    jobId: 'kreview:case-1:1', scope,
    run: { ...trustedRun, internalTrustedCaseBinding: { ...binding, bindingDigest: '0'.repeat(64) } },
  }), { kind: 'PARKED', reason: 'SCOPE_MISMATCH' });
  assert.deepEqual(resolveRecoveryAction({
    jobId: 'kreview:case-1:1', scope, run: { ...trustedRun, knowledge: { orgId: 'org-b' } },
  }), { kind: 'PARKED', reason: 'SCOPE_MISMATCH' });
  assert.deepEqual(runScopeOf(trustedRun as never), scope);
  assert.deepEqual(runScopeOf(legacy as never), scope);
});

test('CR03/CR04：HTTP/Cordis 输出投影去除内部键（含嵌套）并保持 roundId，不靠入参白名单', async () => {
  const binding = await bindingOf();
  const record = {
    runId: 'r-1', appId: 'app-1', input: { secret: true },
    context: { roundId: 'R14', goal: 'g', internalTrustedCaseBinding: binding },
    internalTrustedCaseBinding: binding,
    roleLensBinding: { roleId: 'dm', bindingDigest: 'd' },
    knowledge: { orgId: 'org-a', meta: { internalTrustedCaseBinding: binding, keep: 'yes' } },
    anchor: { sessionId: 'sess-1' },
    result: { sessionId: 'sess-2', artifacts: [] },
    snapshot: { state: 'QUEUED', revision: 1 },
  };
  for (const project of [httpPublicRun(record as any), cordisPublicRun(record as any)]) {
    const out = project as Record<string, unknown>;
    assert.equal(out.roundId, 'R14');
    assert.equal('context' in out, false);
    assert.equal('input' in out, false);
    assert.equal(hasInternalKeyDeep(out), false, '内部键（含嵌套）不得外泄');
    assert.deepEqual(out.anchor, { sessionId: 'sess-1' });
    assert.equal(out.sessionId, 'sess-1');
    assert.deepEqual((out.knowledge as any).meta.keep, 'yes', '非内部业务字段保留');
  }
});

interface DispatchStub {
  calls: { createWork: number; createWorkRun: number };
  runs: Map<string, any>;
}
const makeStubService = (options: { activeRun?: any; legacyReplay?: boolean } = {}) => {
  const state: DispatchStub = { calls: { createWork: 0, createWorkRun: 0 }, runs: new Map() };
  const byIdem = new Map<string, any>();
  const store = {
    workQuery: () => ({ items: [], nextCursor: null }),
    runGet: (runId: string) => state.runs.get(runId),
    runByIdempotencyKey: (appId: string, key: string) => byIdem.get(`${appId}:${key}`),
    activeRunForWork: () => options.activeRun,
  };
  const service = {
    getApp: () => ({ plan: { capabilities: [{ pluginId: 'ec-platform-knowledge' }] } }),
    getStorePort: () => store,
    getRun: (runId: string) => {
      const record = state.runs.get(runId);
      if (record === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
      return record;
    },
    createWork: () => { state.calls.createWork += 1; return { workId: `w-${state.calls.createWork}` }; },
    createWorkRun: (workId: string, input: unknown, _principal: unknown, opts: { idempotencyKey?: string; trustedCaseBinding?: unknown; scenario?: string } = {}) => {
      state.calls.createWorkRun += 1;
      const key = `${'app'}:${opts.idempotencyKey ?? ''}`;
      if (opts.idempotencyKey !== undefined && byIdem.has(key)) {
        throw new PlatformError('RUN_IDEMPOTENCY_CONFLICT', `${byIdem.get(key).runId}:QUEUED`);
      }
      if (options.activeRun !== undefined && state.calls.createWorkRun === 1) {
        throw new PlatformError('WORK_ACTIVE_RUN_EXISTS', `${options.activeRun.runId}:RUNNING`);
      }
      const record: any = {
        runId: `r-${state.calls.createWorkRun}`, appId: 'app', appVersion: '1.0.0', workId, input,
        snapshot: { state: 'QUEUED', revision: 1 },
        ...(opts.trustedCaseBinding !== undefined ? { internalTrustedCaseBinding: opts.trustedCaseBinding } : {}),
      };
      state.runs.set(record.runId, record);
      if (opts.idempotencyKey !== undefined) byIdem.set(key, record);
      return record;
    },
  } as unknown as PlatformControlService;
  return { service, state };
};

const reviewRequest = (ref: ReviewCaseRef) => {
  const { file, patchYaml } = reviewCaseArtifact(ref, '2026-12-22T00:00:00.000Z');
  return { launchId: `kreview:${ref.caseId}:1`, case: ref, patchYaml, contextPath: '', contextFile: file };
};
const curationRequest = (ref: CurationCaseRef) => {
  const { file, patchYaml } = curationCaseArtifact(ref, '2026-12-22T00:00:00.000Z');
  return { launchId: `kcurate:${ref.caseId}:1`, case: ref, patchYaml, contextPath: '', contextFile: file };
};
const dispatchOptions = (trustedCases?: any) => ({
  appId: 'app', appVersion: '1.0.0', principal: { actorId: 'service:test', kind: 'operator' as const, role: 'employee' as const },
  pollIntervalMs: 1, outcomeTimeoutMs: 0, delay: async () => {}, ...(trustedCases !== undefined ? { trustedCases } : {}),
});

test('CR05：两派发非 PG —— 缺端口/查无/错域/错 sourceEvent 拒绝且零创建；合法绑定按顶层形状重放一致；旧记录隔离不重复创建', async () => {
  const binding = await bindingOf();
  const ref: ReviewCaseRef = { ...refShape };
  const refCur: CurationCaseRef = { ...refShape };
  const reviewReq = reviewRequest(ref);
  const curationReq = curationRequest(refCur);
  validateDispatchRequest(reviewReq);
  assert.equal(curationReq.patchYaml, KNOWLEDGE_CURATION_PATCH_YAML);
  const rejectCases: Array<[string, unknown]> = [
    ['TRUSTED_CASE_PORT_MISSING', undefined],
    ['TRUSTED_CASE_NOT_FOUND', async () => undefined],
    ['TRUSTED_CASE_SCOPE_MISMATCH', async () => ({ ...refShape, orgId: 'org-b' })],
    ['TRUSTED_CASE_SCOPE_MISMATCH', async () => ({ ...refShape, sourceEvent: { ...refShape.sourceEvent, eventId: 'ev-x' } })],
  ];
  for (const code of ['review', 'curation'] as const) {
    for (const [expected, trustedCases] of rejectCases) {
      const { service, state } = makeStubService();
      const adapter = code === 'review'
        ? createKnowledgeReviewDispatch(service, dispatchOptions(trustedCases as any))
        : createKnowledgeCurationDispatch(service, dispatchOptions(trustedCases as any));
      await assert.rejects(() => adapter(code === 'review' ? reviewReq : curationReq), (e: unknown) =>
        e instanceof PlatformError && e.code === expected, `${code}:${expected}`);
      assert.equal(state.calls.createWork, 0, `${code} 拒绝时不得建 Work`);
      assert.equal(state.calls.createWorkRun, 0, `${code} 拒绝时创建零写入`);
      assert.equal(state.runs.size, 0);
    }
    // 合法受信记录：创建一次并把绑定按真实 Run 顶层形状落库；重放同输入复用同一 Run。
    const trustedCases = async (r: typeof refShape) =>
      (r.caseId === refShape.caseId && r.pluginId === refShape.pluginId && r.orgId === refShape.orgId
        && r.projectId === refShape.projectId && (r.region ?? '') === refShape.region
        && r.sourceEvent?.eventId === refShape.sourceEvent.eventId) ? { ...refShape } : undefined;
    const { service, state } = makeStubService();
    const adapter = code === 'review'
      ? createKnowledgeReviewDispatch(service, dispatchOptions(trustedCases as any))
      : createKnowledgeCurationDispatch(service, dispatchOptions(trustedCases as any));
    const first = await adapter(code === 'review' ? reviewReq : curationReq);
    assert.equal(state.calls.createWorkRun, 1);
    assert.deepEqual(state.runs.get(first.runId as string)?.internalTrustedCaseBinding, binding, '真实形状：顶层绑定');
    const again = await adapter(code === 'review' ? reviewReq : curationReq);
    assert.equal(again.runId, first.runId);
    assert.equal(state.runs.size, 1, '重放不重复创建');
  }
  // 错摘要/旧记录无绑定：重放拒绝（明确隔离），不重复创建新 Run。
  const { service, state } = makeStubService();
  const adapter = createKnowledgeReviewDispatch(service, dispatchOptions((async () => ({ ...refShape })) as any));
  const created = await adapter(reviewReq);
  state.runs.set(created.runId as string, { ...state.runs.get(created.runId as string), internalTrustedCaseBinding: { ...binding, bindingDigest: '0'.repeat(64) } });
  await assert.rejects(() => adapter(reviewReq), (e: unknown) =>
    e instanceof PlatformError && e.code === 'TRUSTED_CASE_REPLAY_MISMATCH');
  assert.equal(state.runs.size, 1, '旧记录无绑定不重复创建');
  // curation 活动旧记录无绑定：隔离拒绝，不静默等待、不新建。
  const activeLegacy = { runId: 'legacy-1', snapshot: { state: 'RUNNING' } };
  const legacyStub = makeStubService({ activeRun: activeLegacy });
  const legacyAdapter = createKnowledgeCurationDispatch(legacyStub.service, dispatchOptions((async () => ({ ...refShape })) as any));
  await assert.rejects(() => legacyAdapter(curationReq), (e: unknown) =>
    e instanceof PlatformError && e.code === 'TRUSTED_CASE_REPLAY_MISMATCH');
  assert.equal(legacyStub.state.runs.size, 0);
  assert.equal(legacyStub.state.calls.createWorkRun, 1, '只尝试一次创建，未再建新 Run');
  // assertTrustedCaseReplay 对合法顶层绑定不抛。
  assert.doesNotThrow(() => assertTrustedCaseReplay({ internalTrustedCaseBinding: binding }, binding, 'kreview:case-1:1'));
});
